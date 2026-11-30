import { describe, expect, test } from "bun:test";

import { renderToStaticMarkup } from "react-dom/server";

import { AgendaRow } from "../src/components/AgendaRow";

describe("AgendaRow layout", () => {
  test("uses a two-column time layout when time is present", () => {
    const html = renderToStaticMarkup(
      <AgendaRow time="9:30 AM" title="Supplier sync" onSelect={() => {}} />
    );

    expect(html).toContain("grid-cols-[4.75rem_minmax(0,1fr)]");
    expect(html).toContain("9:30 AM");
    expect(html).toContain("Supplier sync");
  });

  test("collapses to a single column when time is empty", () => {
    const html = renderToStaticMarkup(
      <AgendaRow time="" title="Undated call task" onSelect={() => {}} />
    );

    expect(html).toContain("grid-cols-1");
    expect(html).not.toContain("grid-cols-[4.75rem_minmax(0,1fr)]");
    expect(html).toContain("Undated call task");
  });
});
