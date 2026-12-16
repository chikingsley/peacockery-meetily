//! Outlook contacts lookup backed by the live Outlook Web REST session.
//!
//! Queries `/me/contacts` (and best-effort `/me/people`) with a 15-minute
//! in-memory cache scoped by `(account_epoch, account)`, performing one forced
//! token refresh on HTTP 401 and returning `[]` gracefully whenever Outlook is
//! not signed in, disconnected, or offline.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::outlook_calendar::{
    account_epoch, active_auth_for_contacts, force_renew_auth_for_contacts, get_outlook_json, Auth,
    OutlookHttpError,
};

const CONTACTS_SELECT: &str =
    "Id,DisplayName,EmailAddresses,CompanyName,BusinessPhones,MobilePhone";
const CONTACTS_PATH: &str =
    "/me/contacts?$top=250&$select=Id,DisplayName,EmailAddresses,CompanyName,BusinessPhones,MobilePhone";
const PEOPLE_PATH: &str = "/me/people?$top=100";
const MAX_CONTACT_PAGES: usize = 20;
const CACHE_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutlookContact {
    pub display_name: String,
    pub email: Option<String>,
    pub company: Option<String>,
    pub phone: Option<String>,
    pub contact_ref: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutlookContactsSearchResult {
    pub contacts: Vec<OutlookContact>,
    pub truncated: bool,
}

struct ContactsCache {
    account_epoch: u64,
    account: String,
    fetched_at: Instant,
    contacts: Vec<OutlookContact>,
    truncated: bool,
}

static CONTACTS_CACHE: LazyLock<Mutex<Option<ContactsCache>>> = LazyLock::new(|| Mutex::new(None));

pub fn clear_cache() {
    *CONTACTS_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

fn trailing_parens_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\s*[(\u{ff08}][^()\u{ff08}\u{ff09}]*[)\u{ff09}]\s*$")
            .expect("valid trailing parens regex")
    });
    &RE
}

fn unclosed_trailing_paren_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(.+?)\s*[(\u{ff08}][^()\u{ff08}\u{ff09}]+$")
            .expect("valid unclosed paren regex")
    });
    &RE
}

fn credential_or_corp_suffix_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)^(?:jr\.?|sr\.?|ii|iii|iv|v|phd|ph\.d\.?|md|m\.d\.?|pe|p\.e\.?|cpa|esq\.?|inc\.?|llc|ltd\.?|corp\.?|co\.?)$",
        )
        .expect("valid suffix regex")
    });
    &RE
}

/// Strip generic ASCII/fullwidth trailing org tags and normalize whitespace / `Last, First`.
pub fn clean_contact_display_name(raw: &str) -> Option<String> {
    let mut collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.contains('@') {
        return None;
    }

    while trailing_parens_re().is_match(&collapsed) {
        collapsed = trailing_parens_re()
            .replace(&collapsed, "")
            .trim()
            .to_string();
    }
    if let Some(caps) = unclosed_trailing_paren_re().captures(&collapsed) {
        if let Some(prefix) = caps.get(1) {
            let trimmed = prefix.as_str().trim();
            if !trimmed.is_empty() {
                collapsed = trimmed.to_string();
            }
        }
    }

    if let Some(comma_idx) = collapsed.find(',') {
        if !collapsed[comma_idx + 1..].contains(',') {
            let left = collapsed[..comma_idx].trim();
            let right = collapsed[comma_idx + 1..].trim();
            if !left.is_empty()
                && !right.is_empty()
                && !credential_or_corp_suffix_re().is_match(right)
            {
                collapsed = format!("{right} {left}");
            }
        }
    }

    let cleaned = collapsed.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.is_empty()
        || cleaned.chars().count() > 80
        || !cleaned.chars().any(char::is_alphabetic)
    {
        return None;
    }
    Some(cleaned)
}

fn non_empty_str(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extract_first_email(item: &Value) -> Option<(String, Option<String>)> {
    for key in ["EmailAddresses", "ScoredEmailAddresses"] {
        if let Some(arr) = item[key].as_array() {
            for entry in arr {
                if let Some(addr) = non_empty_str(&entry["Address"]) {
                    return Some((addr, non_empty_str(&entry["Name"])));
                }
            }
        }
    }
    None
}

fn extract_first_phone(item: &Value) -> Option<String> {
    if let Some(mobile) = non_empty_str(&item["MobilePhone"]) {
        return Some(mobile);
    }
    if let Some(phones) = item["BusinessPhones"].as_array() {
        for p in phones {
            if let Some(num) = non_empty_str(p) {
                return Some(num);
            }
        }
    }
    if let Some(phones) = item["Phones"].as_array() {
        for p in phones {
            if let Some(num) = non_empty_str(&p["Number"]) {
                return Some(num);
            }
        }
    }
    None
}

pub fn parse_outlook_contact_items(items: &[Value], ref_prefix: &str) -> Vec<OutlookContact> {
    let mut out = Vec::new();
    for item in items {
        let email_entry = extract_first_email(item);
        let email = email_entry.as_ref().map(|(addr, _)| addr.clone());
        let email_name = email_entry.and_then(|(_, name)| name);

        let raw_name = non_empty_str(&item["DisplayName"]).or(email_name);
        let Some(display_name) = raw_name.as_deref().and_then(clean_contact_display_name) else {
            continue;
        };

        let company = non_empty_str(&item["CompanyName"]);
        let phone = extract_first_phone(item);
        let contact_ref = non_empty_str(&item["Id"])
            .map(|id| format!("outlook:{ref_prefix}:{id}"))
            .or_else(|| {
                email
                    .as_ref()
                    .map(|addr| format!("outlook:email:{}", addr.to_lowercase()))
            });

        out.push(OutlookContact {
            display_name,
            email,
            company,
            phone,
            contact_ref,
        });
    }
    out
}

/// Deduplicate Outlook contacts strictly by stable identity (`contact_ref` or verified lowercase `email`).
/// Never merges distinct people who merely share the same `display_name`.
pub fn merge_and_dedup_contacts(contacts: Vec<OutlookContact>) -> Vec<OutlookContact> {
    let mut merged: Vec<OutlookContact> = Vec::new();
    let mut by_contact_ref: HashMap<String, usize> = HashMap::new();
    let mut by_email: HashMap<String, usize> = HashMap::new();

    for contact in contacts {
        // Contact IDs / contact_ref are case-sensitive (e.g. Base64 Graph/Outlook IDs);
        // only email addresses are normalized case-insensitively.
        let ref_key = contact
            .contact_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let email_key = contact
            .email
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);

        let existing_idx = ref_key
            .as_deref()
            .and_then(|k| by_contact_ref.get(k).copied())
            .or_else(|| email_key.as_deref().and_then(|k| by_email.get(k).copied()));

        if let Some(idx) = existing_idx {
            let slot = &mut merged[idx];
            if slot.email.is_none() && contact.email.is_some() {
                slot.email = contact.email.clone();
                if let Some(ek) = email_key {
                    by_email.insert(ek, idx);
                }
            }
            if slot.company.is_none() && contact.company.is_some() {
                slot.company = contact.company;
            }
            if slot.phone.is_none() && contact.phone.is_some() {
                slot.phone = contact.phone;
            }
            if slot.contact_ref.is_none() && contact.contact_ref.is_some() {
                slot.contact_ref = contact.contact_ref;
                if let Some(rk) = ref_key {
                    by_contact_ref.insert(rk, idx);
                }
            }
        } else {
            let idx = merged.len();
            if let Some(rk) = ref_key {
                by_contact_ref.insert(rk, idx);
            }
            if let Some(ek) = email_key {
                by_email.insert(ek, idx);
            }
            merged.push(contact);
        }
    }

    merged.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.display_name.cmp(&b.display_name))
            .then_with(|| {
                a.email
                    .as_deref()
                    .unwrap_or("")
                    .to_lowercase()
                    .cmp(&b.email.as_deref().unwrap_or("").to_lowercase())
            })
            .then_with(|| {
                a.company
                    .as_deref()
                    .unwrap_or("")
                    .to_lowercase()
                    .cmp(&b.company.as_deref().unwrap_or("").to_lowercase())
            })
            .then_with(|| {
                a.contact_ref
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.contact_ref.as_deref().unwrap_or(""))
            })
    });
    merged
}

pub fn filter_contacts(contacts: &[OutlookContact], query: Option<&str>) -> Vec<OutlookContact> {
    let raw = query.unwrap_or("").trim();
    if raw.is_empty() {
        return contacts.to_vec();
    }
    let tokens: Vec<String> = raw
        .split_whitespace()
        .map(str::to_lowercase)
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.is_empty() {
        return contacts.to_vec();
    }

    contacts
        .iter()
        .filter(|contact| {
            let haystack = format!(
                "{} {} {} {}",
                contact.display_name,
                contact.email.as_deref().unwrap_or(""),
                contact.company.as_deref().unwrap_or(""),
                contact.phone.as_deref().unwrap_or(""),
            )
            .to_lowercase();
            tokens.iter().all(|tok| haystack.contains(tok))
        })
        .cloned()
        .collect()
}

fn read_cached_contacts_from(
    cache_lock: &Mutex<Option<ContactsCache>>,
    expected_epoch: u64,
    account: &str,
) -> Option<(Vec<OutlookContact>, bool)> {
    let guard = cache_lock.lock().unwrap_or_else(|p| p.into_inner());
    let cache = guard.as_ref()?;
    if cache.account_epoch == expected_epoch
        && cache.account.eq_ignore_ascii_case(account)
        && cache.fetched_at.elapsed() < CACHE_TTL
    {
        Some((cache.contacts.clone(), cache.truncated))
    } else {
        None
    }
}

fn write_cached_contacts_checked(
    cache_lock: &Mutex<Option<ContactsCache>>,
    expected_epoch: u64,
    current_epoch: &impl Fn() -> u64,
    account: String,
    contacts: Vec<OutlookContact>,
    truncated: bool,
) -> bool {
    let mut guard = cache_lock.lock().unwrap_or_else(|p| p.into_inner());
    if current_epoch() != expected_epoch {
        return false;
    }
    *guard = Some(ContactsCache {
        account_epoch: expected_epoch,
        account,
        fetched_at: Instant::now(),
        contacts,
        truncated,
    });
    true
}

fn build_odata_search_param(query: &str) -> Option<String> {
    let cleaned: String = query
        .chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\\')
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let quoted = format!("\"{collapsed}\"");
    let encoded: String = url::form_urlencoded::byte_serialize(quoted.as_bytes()).collect();
    Some(encoded)
}

struct ContactsFetchSession<F, FFut, R, RFut>
where
    F: FnMut(Auth, String) -> FFut,
    FFut: Future<Output = Result<Value, OutlookHttpError>>,
    R: FnMut(String) -> RFut,
    RFut: Future<Output = Option<Auth>>,
{
    auth: Auth,
    expected_epoch: u64,
    refreshed: bool,
    fetch_json: F,
    renew_auth: R,
}

impl<F, FFut, R, RFut> ContactsFetchSession<F, FFut, R, RFut>
where
    F: FnMut(Auth, String) -> FFut,
    FFut: Future<Output = Result<Value, OutlookHttpError>>,
    R: FnMut(String) -> RFut,
    RFut: Future<Output = Option<Auth>>,
{
    async fn get_json(
        &mut self,
        path: &str,
        current_epoch: &impl Fn() -> u64,
    ) -> Result<Value, OutlookHttpError> {
        if current_epoch() != self.expected_epoch {
            return Err(OutlookHttpError::Other("Outlook account changed.".into()));
        }
        match (self.fetch_json)(self.auth.clone(), path.to_string()).await {
            Ok(val) => Ok(val),
            Err(OutlookHttpError::Unauthorized) if !self.refreshed => {
                self.refreshed = true;
                let stale_token = self.auth.token.clone();
                let Some(fresh_auth) = (self.renew_auth)(stale_token).await else {
                    return Err(OutlookHttpError::Unauthorized);
                };
                if current_epoch() != self.expected_epoch
                    || !fresh_auth.account.eq_ignore_ascii_case(&self.auth.account)
                {
                    return Err(OutlookHttpError::Other("Outlook account changed.".into()));
                }
                self.auth = fresh_auth;
                (self.fetch_json)(self.auth.clone(), path.to_string()).await
            }
            Err(err) => Err(err),
        }
    }
}

async fn fetch_contacts_pages<F, FFut, R, RFut>(
    session: &mut ContactsFetchSession<F, FFut, R, RFut>,
    current_epoch: &impl Fn() -> u64,
) -> Result<(Vec<OutlookContact>, bool), OutlookHttpError>
where
    F: FnMut(Auth, String) -> FFut,
    FFut: Future<Output = Result<Value, OutlookHttpError>>,
    R: FnMut(String) -> RFut,
    RFut: Future<Output = Option<Auth>>,
{
    let mut all = Vec::new();
    let mut next_path = CONTACTS_PATH.to_string();
    let mut truncated = false;

    for page_idx in 0..MAX_CONTACT_PAGES {
        let page = session.get_json(&next_path, current_epoch).await?;
        if current_epoch() != session.expected_epoch {
            return Err(OutlookHttpError::Other("Outlook account changed.".into()));
        }
        if let Some(items) = page["value"].as_array() {
            all.extend(parse_outlook_contact_items(items, "contact"));
        }
        match page["@odata.nextLink"].as_str() {
            Some(next) if next.starts_with("https://outlook.office.com/api/v2.0/") => {
                if page_idx + 1 == MAX_CONTACT_PAGES {
                    truncated = true;
                    break;
                }
                next_path = next.to_string();
            }
            _ => break,
        }
    }

    // Best-effort `/me/people` enrichment; 401 triggers the single forced token refresh via session.
    if let Ok(people_page) = session.get_json(PEOPLE_PATH, current_epoch).await {
        if let Some(items) = people_page["value"].as_array() {
            all.extend(parse_outlook_contact_items(items, "person"));
        }
    }

    if current_epoch() != session.expected_epoch {
        return Err(OutlookHttpError::Other("Outlook account changed.".into()));
    }
    Ok((merge_and_dedup_contacts(all), truncated))
}

async fn fetch_server_search<F, FFut, R, RFut>(
    session: &mut ContactsFetchSession<F, FFut, R, RFut>,
    query: &str,
    current_epoch: &impl Fn() -> u64,
) -> Vec<OutlookContact>
where
    F: FnMut(Auth, String) -> FFut,
    FFut: Future<Output = Result<Value, OutlookHttpError>>,
    R: FnMut(String) -> RFut,
    RFut: Future<Output = Option<Auth>>,
{
    let Some(encoded) = build_odata_search_param(query) else {
        return Vec::new();
    };
    let mut extra = Vec::new();
    let contacts_search_path =
        format!("/me/contacts?$top=100&$select={CONTACTS_SELECT}&$search={encoded}");
    if let Ok(page) = session.get_json(&contacts_search_path, current_epoch).await {
        if let Some(items) = page["value"].as_array() {
            extra.extend(parse_outlook_contact_items(items, "contact"));
        }
    }
    let people_search_path = format!("/me/people?$top=100&$search={encoded}");
    if let Ok(page) = session.get_json(&people_search_path, current_epoch).await {
        if let Some(items) = page["value"].as_array() {
            extra.extend(parse_outlook_contact_items(items, "person"));
        }
    }
    if current_epoch() != session.expected_epoch {
        return Vec::new();
    }
    extra
}

async fn search_contacts_with<F, FFut, R, RFut>(
    cache_lock: &Mutex<Option<ContactsCache>>,
    auth: Auth,
    expected_epoch: u64,
    query: Option<&str>,
    current_epoch: impl Fn() -> u64,
    fetch_json: F,
    renew_auth: R,
) -> OutlookContactsSearchResult
where
    F: FnMut(Auth, String) -> FFut,
    FFut: Future<Output = Result<Value, OutlookHttpError>>,
    R: FnMut(String) -> RFut,
    RFut: Future<Output = Option<Auth>>,
{
    let mut session = ContactsFetchSession {
        auth: auth.clone(),
        expected_epoch,
        refreshed: false,
        fetch_json,
        renew_auth,
    };

    let (base_contacts, truncated) = if let Some(cached) =
        read_cached_contacts_from(cache_lock, expected_epoch, &auth.account)
    {
        cached
    } else {
        match fetch_contacts_pages(&mut session, &current_epoch).await {
            Ok((contacts, truncated)) => {
                if !write_cached_contacts_checked(
                    cache_lock,
                    expected_epoch,
                    &current_epoch,
                    auth.account,
                    contacts.clone(),
                    truncated,
                ) {
                    return OutlookContactsSearchResult::default();
                }
                (contacts, truncated)
            }
            Err(err) => {
                log::debug!("Outlook contacts fetch skipped: {:?}", err);
                return OutlookContactsSearchResult::default();
            }
        }
    };

    let trimmed_query = query.map(str::trim).filter(|s| !s.is_empty());
    if truncated {
        if let Some(q) = trimmed_query {
            let extra = fetch_server_search(&mut session, q, &current_epoch).await;
            if current_epoch() != expected_epoch {
                return OutlookContactsSearchResult::default();
            }
            if !extra.is_empty() {
                let mut combined = base_contacts;
                combined.extend(extra);
                let merged = merge_and_dedup_contacts(combined);
                return OutlookContactsSearchResult {
                    contacts: filter_contacts(&merged, Some(q)),
                    truncated: true,
                };
            }
        }
    }

    if current_epoch() != expected_epoch {
        return OutlookContactsSearchResult::default();
    }
    OutlookContactsSearchResult {
        contacts: filter_contacts(&base_contacts, trimmed_query),
        truncated,
    }
}

#[tauri::command]
pub async fn search_outlook_contacts(
    app: tauri::AppHandle,
    query: Option<String>,
) -> Result<OutlookContactsSearchResult, String> {
    let epoch = account_epoch();
    let Some(auth) = active_auth_for_contacts(&app).await else {
        return Ok(OutlookContactsSearchResult::default());
    };
    if account_epoch() != epoch {
        return Ok(OutlookContactsSearchResult::default());
    }

    let app_for_renew = app.clone();
    let results = search_contacts_with(
        &CONTACTS_CACHE,
        auth,
        epoch,
        query.as_deref(),
        account_epoch,
        |auth, path| async move { get_outlook_json(&auth, &path).await },
        move |stale_token| {
            let handle = app_for_renew.clone();
            async move { force_renew_auth_for_contacts(&handle, &stale_token).await }
        },
    )
    .await;

    Ok(results)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::Arc;

    use super::*;
    use serde_json::json;

    #[test]
    fn cleans_generic_org_parens_and_last_first_names() {
        assert_eq!(
            clean_contact_display_name("Alex Rivera (Acme Corp)"),
            Some("Alex Rivera".into())
        );
        assert_eq!(
            clean_contact_display_name("Morgan Lee \u{ff08}Northwind\u{ff09}"),
            Some("Morgan Lee".into())
        );
        assert_eq!(
            clean_contact_display_name("Jordan Patel (Contoso"),
            Some("Jordan Patel".into())
        );
        assert_eq!(
            clean_contact_display_name("Rivera, Alex"),
            Some("Alex Rivera".into())
        );
        assert_eq!(
            clean_contact_display_name("Taylor Kim, PE"),
            Some("Taylor Kim, PE".into())
        );
        assert_eq!(clean_contact_display_name("alex@example.com"), None);
        assert_eq!(clean_contact_display_name("   "), None);
    }

    #[test]
    fn parses_merges_and_filters_contacts_and_people() {
        let contact_items = vec![
            json!({
                "Id": "c1",
                "DisplayName": "Alex Rivera (Acme Corp)",
                "EmailAddresses": [{"Address": "alex@acme.example", "Name": "Alex Rivera"}],
                "CompanyName": "Acme Corp",
                "BusinessPhones": ["+1-555-0101"],
                "MobilePhone": null
            }),
            json!({
                "Id": "c2",
                "DisplayName": "Patel, Jordan",
                "EmailAddresses": [{"Address": "jordan@northwind.example"}],
                "CompanyName": "Northwind Labs",
                "BusinessPhones": [],
                "MobilePhone": "+1-555-0202"
            }),
        ];
        let people_items = vec![
            json!({
                "Id": "p1",
                "DisplayName": "Alex Rivera",
                "ScoredEmailAddresses": [{"Address": "ALEX@ACME.EXAMPLE"}],
                "CompanyName": "",
                "Phones": [{"Number": "+1-555-9999"}]
            }),
            json!({
                "Id": "p2",
                "DisplayName": "Morgan Lee \u{ff08}Fabrikam\u{ff09}",
                "ScoredEmailAddresses": [{"Address": "morgan@fabrikam.example"}],
                "CompanyName": "Fabrikam",
                "Phones": [{"Number": "+1-555-0303"}]
            }),
        ];

        let mut combined = parse_outlook_contact_items(&contact_items, "contact");
        combined.extend(parse_outlook_contact_items(&people_items, "person"));
        let merged = merge_and_dedup_contacts(combined);

        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].display_name, "Alex Rivera");
        assert_eq!(merged[0].company.as_deref(), Some("Acme Corp"));
        assert_eq!(merged[0].phone.as_deref(), Some("+1-555-0101"));
        assert_eq!(merged[0].contact_ref.as_deref(), Some("outlook:contact:c1"));
        assert_eq!(merged[1].display_name, "Jordan Patel");
        assert_eq!(merged[2].display_name, "Morgan Lee");
        assert_eq!(merged[2].phone.as_deref(), Some("+1-555-0303"));

        let filtered_company = filter_contacts(&merged, Some("northwind"));
        assert_eq!(filtered_company.len(), 1);
        assert_eq!(filtered_company[0].display_name, "Jordan Patel");

        let filtered_multi = filter_contacts(&merged, Some("alex acme"));
        assert_eq!(filtered_multi.len(), 1);
        assert_eq!(filtered_multi[0].display_name, "Alex Rivera");

        let all = filter_contacts(&merged, None);
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn never_merges_distinct_same_name_people_with_different_emails_or_ids() {
        let items = vec![
            json!({
                "Id": "c1",
                "DisplayName": "John Smith",
                "EmailAddresses": [{"Address": "john@acme.example"}],
                "CompanyName": "Acme Corp",
                "BusinessPhones": ["+1-555-1000"]
            }),
            json!({
                "Id": "c2",
                "DisplayName": "John Smith",
                "EmailAddresses": [{"Address": "john@beta.example"}],
                "CompanyName": "Beta LLC",
                "BusinessPhones": ["+1-555-2000"]
            }),
            json!({
                "Id": "c3",
                "DisplayName": "John Smith",
                "EmailAddresses": [],
                "CompanyName": "Gamma Inc",
                "BusinessPhones": ["+1-555-3000"]
            }),
            json!({
                "Id": "c4",
                "DisplayName": "John Smith",
                "EmailAddresses": [],
                "CompanyName": "Delta Co",
                "BusinessPhones": ["+1-555-4000"]
            }),
        ];

        let parsed = parse_outlook_contact_items(&items, "contact");
        let merged = merge_and_dedup_contacts(parsed);

        assert_eq!(merged.len(), 4);
        assert_eq!(merged[0].company.as_deref(), Some("Delta Co"));
        assert_eq!(merged[1].company.as_deref(), Some("Gamma Inc"));
        assert_eq!(merged[2].email.as_deref(), Some("john@acme.example"));
        assert_eq!(merged[2].company.as_deref(), Some("Acme Corp"));
        assert_eq!(merged[3].email.as_deref(), Some("john@beta.example"));
        assert_eq!(merged[3].company.as_deref(), Some("Beta LLC"));
    }

    #[tokio::test]
    async fn disconnect_race_discards_inflight_response_and_never_repopulates_cache() {
        let cache = Mutex::new(None);
        let epoch = Arc::new(AtomicU64::new(1));
        let epoch_for_fetch = Arc::clone(&epoch);
        let epoch_for_check = Arc::clone(&epoch);

        let auth = Auth {
            token: "tok-1".into(),
            account: "user@example.test".into(),
        };

        let results = search_contacts_with(
            &cache,
            auth.clone(),
            1,
            None,
            move || epoch_for_check.load(Ordering::SeqCst),
            move |_auth, path| {
                let epoch_ref = Arc::clone(&epoch_for_fetch);
                async move {
                    if path.starts_with("/me/contacts") {
                        // Simulate user clicking Disconnect while HTTP fetch is in flight!
                        epoch_ref.fetch_add(1, Ordering::SeqCst);
                        Ok(json!({
                            "value": [{
                                "Id": "c1",
                                "DisplayName": "Leaked Contact",
                                "EmailAddresses": [{"Address": "leaked@example.test"}]
                            }]
                        }))
                    } else {
                        Ok(json!({ "value": [] }))
                    }
                }
            },
            |_stale| async { None },
        )
        .await;

        assert!(results.contacts.is_empty());
        assert!(!results.truncated);
        assert!(cache.lock().unwrap().is_none());
        assert!(read_cached_contacts_from(&cache, 1, &auth.account).is_none());
        assert!(read_cached_contacts_from(&cache, 2, &auth.account).is_none());
    }

    #[tokio::test]
    async fn http_401_triggers_single_forced_token_renewal_and_does_not_cache_on_auth_failure() {
        let cache = Mutex::new(None);
        let renew_calls = Arc::new(AtomicUsize::new(0));
        let renew_calls_clone = Arc::clone(&renew_calls);

        let stale_auth = Auth {
            token: "expired-tok".into(),
            account: "user@example.test".into(),
        };

        // 1. 401 followed by successful forced renewal retries once and succeeds.
        let results = search_contacts_with(
            &cache,
            stale_auth.clone(),
            1,
            None,
            || 1,
            |auth, path| async move {
                if auth.token == "expired-tok" {
                    return Err(OutlookHttpError::Unauthorized);
                }
                if path.starts_with("/me/contacts") {
                    Ok(json!({
                        "value": [{
                            "Id": "c1",
                            "DisplayName": "Fresh Contact",
                            "EmailAddresses": [{"Address": "fresh@example.test"}]
                        }]
                    }))
                } else {
                    Ok(json!({ "value": [] }))
                }
            },
            move |stale| {
                let counter = Arc::clone(&renew_calls_clone);
                async move {
                    assert_eq!(stale, "expired-tok");
                    counter.fetch_add(1, Ordering::SeqCst);
                    Some(Auth {
                        token: "refreshed-tok".into(),
                        account: "user@example.test".into(),
                    })
                }
            },
        )
        .await;

        assert_eq!(renew_calls.load(Ordering::SeqCst), 1);
        assert_eq!(results.contacts.len(), 1);
        assert_eq!(results.contacts[0].display_name, "Fresh Contact");
        assert!(!results.truncated);
        assert!(read_cached_contacts_from(&cache, 1, "user@example.test").is_some());

        // 2. Persistent 401 when forced renewal fails must NOT cache an empty list.
        let fail_cache = Mutex::new(None);
        let fail_renew_calls = Arc::new(AtomicUsize::new(0));
        let fail_renew_clone = Arc::clone(&fail_renew_calls);
        let empty = search_contacts_with(
            &fail_cache,
            stale_auth,
            1,
            None,
            || 1,
            |_auth, _path| async { Err(OutlookHttpError::Unauthorized) },
            move |_stale| {
                let counter = Arc::clone(&fail_renew_clone);
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    None
                }
            },
        )
        .await;

        assert!(empty.contacts.is_empty());
        assert!(!empty.truncated);
        assert_eq!(fail_renew_calls.load(Ordering::SeqCst), 1);
        assert!(fail_cache.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn paginated_directory_beyond_20_pages_marks_truncated_and_falls_back_to_odata_search() {
        let cache = Mutex::new(None);
        let fetched_paths = Arc::new(Mutex::new(Vec::<String>::new()));
        let paths_clone = Arc::clone(&fetched_paths);

        let auth = Auth {
            token: "tok".into(),
            account: "user@example.test".into(),
        };

        let results = search_contacts_with(
            &cache,
            auth,
            1,
            Some("Zoe"),
            || 1,
            move |_auth, path| {
                let paths = Arc::clone(&paths_clone);
                async move {
                    paths.lock().unwrap().push(path.clone());
                    if path.contains("$search=") && path.starts_with("/me/contacts") {
                        return Ok(json!({
                            "value": [{
                                "Id": "c-zoe",
                                "DisplayName": "Zoe Alvarez",
                                "EmailAddresses": [{"Address": "zoe@example.test"}],
                                "CompanyName": "Tail Page Corp"
                            }]
                        }));
                    }
                    if path.starts_with("/me/people") {
                        return Ok(json!({ "value": [] }));
                    }
                    // Simulate > 20 pages of contacts where Zoe is past page 20.
                    let page_num: usize = path
                        .split("page=")
                        .nth(1)
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(1);
                    Ok(json!({
                        "value": [{
                            "Id": format!("c-{page_num}"),
                            "DisplayName": format!("Person Page {page_num}"),
                            "EmailAddresses": [{"Address": format!("p{page_num}@example.test")}]
                        }],
                        "@odata.nextLink": format!("https://outlook.office.com/api/v2.0/me/contacts?page={}", page_num + 1)
                    }))
                }
            },
            |_stale| async { None },
        )
        .await;

        assert_eq!(results.contacts.len(), 1);
        assert_eq!(results.contacts[0].display_name, "Zoe Alvarez");
        assert!(results.truncated);
        let cached = read_cached_contacts_from(&cache, 1, "user@example.test").unwrap();
        assert_eq!(cached.0.len(), MAX_CONTACT_PAGES);
        assert!(cached.1, "cache should record truncated=true");
        let paths = fetched_paths.lock().unwrap();
        assert!(paths.iter().any(|p| p.contains("$search=%22Zoe%22")));
    }

    #[test]
    fn preserves_case_distinct_contact_ids_without_collapsing() {
        let items = vec![
            json!({
                "Id": "AAMkAbc",
                "DisplayName": "Alice Chen",
                "EmailAddresses": [{"Address": "alice.one@acme.example"}],
                "CompanyName": "Acme Corp",
                "BusinessPhones": ["+1-555-1100"]
            }),
            json!({
                "Id": "AAMkabc",
                "DisplayName": "Alice Chen",
                "EmailAddresses": [{"Address": "alice.two@beta.example"}],
                "CompanyName": "Beta LLC",
                "BusinessPhones": ["+1-555-2200"]
            }),
            json!({
                "Id": "AAMkXyz",
                "DisplayName": "Morgan Lee",
                "EmailAddresses": [],
                "CompanyName": "Gamma Inc"
            }),
            json!({
                "Id": "AAMkxyz",
                "DisplayName": "Morgan Lee",
                "EmailAddresses": [],
                "CompanyName": "Delta Co"
            }),
        ];

        let parsed = parse_outlook_contact_items(&items, "contact");
        let merged = merge_and_dedup_contacts(parsed);

        assert_eq!(merged.len(), 4);
        let refs: Vec<&str> = merged
            .iter()
            .filter_map(|c| c.contact_ref.as_deref())
            .collect();
        assert!(refs.contains(&"outlook:contact:AAMkAbc"));
        assert!(refs.contains(&"outlook:contact:AAMkabc"));
        assert!(refs.contains(&"outlook:contact:AAMkXyz"));
        assert!(refs.contains(&"outlook:contact:AAMkxyz"));
        assert_eq!(
            merged
                .iter()
                .find(|c| c.contact_ref.as_deref() == Some("outlook:contact:AAMkAbc"))
                .and_then(|c| c.email.as_deref()),
            Some("alice.one@acme.example")
        );
        assert_eq!(
            merged
                .iter()
                .find(|c| c.contact_ref.as_deref() == Some("outlook:contact:AAMkabc"))
                .and_then(|c| c.email.as_deref()),
            Some("alice.two@beta.example")
        );
    }
}
