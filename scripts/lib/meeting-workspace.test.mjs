import assert from "node:assert/strict";
import test from "node:test";
import { buildDefaultCallBrief } from "./meeting-workspace.mjs";

test("buildDefaultCallBrief extracts objective, context, contacts, and trailing Trello URL", () => {
  const brief = buildDefaultCallBrief({
    title: "Call Ryan Lien at PCI at 480-753-6033",
    cardDesc: [
      "**Last real touch:** Never emailed | **Waiting on:** Chi",
      "",
      "Interior contractor for framing, drywall, insulation and firestopping.",
      "",
      "**Contacts**",
      "",
      "**Ryan Lien**",
      "General Manager | PCI Phoenix Commercial",
      "Branch main line: 480-753-6033",
      "",
      "## Documents",
      "",
      "[Company folder](https://example.com/folder)",
    ].join("\n"),
    cardUrl: "https://trello.com/c/A3cYfKoT",
  });

  assert.match(brief, /^Objective: Call Ryan Lien at PCI at 480-753-6033/);
  assert.match(brief, /Context:\nLast real touch: Never emailed/);
  assert.match(brief, /Interior contractor for framing, drywall, insulation and firestopping\./);
  assert.match(brief, /Contacts:\nRyan Lien\nGeneral Manager \| PCI Phoenix Commercial/);
  assert.doesNotMatch(brief, /Documents/);
  assert.ok(brief.endsWith("\n\nhttps://trello.com/c/A3cYfKoT"));
});

test("buildDefaultCallBrief omits generic batch-card contacts note", () => {
  const brief = buildDefaultCallBrief({
    title: "Call Industrial Automation Services at 480-413-0899",
    cardDesc: [
      "Second touch for suppliers.",
      "",
      "Source: Supplier Contacts sheet of BOM and Supplier List.xlsx",
      "",
      "**Contacts**",
      "",
      "Each supplier's email address and phone number is on its checklist item and in the Supplier Contacts sheet.",
    ].join("\n"),
    cardUrl: "https://trello.com/c/12z0q0FL",
  });

  assert.match(brief, /Objective: Call Industrial Automation Services/);
  assert.doesNotMatch(brief, /Contacts:/);
  assert.doesNotMatch(brief, /Source:/);
  assert.ok(brief.endsWith("\n\nhttps://trello.com/c/12z0q0FL"));
});
