// React discards a component's state, and ignores late setState calls, when
// its key changes. These pin the key of every panel that holds per-customer
// state, so nothing typed or fetched for one customer can show under another.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import messages from "@app-messages";
import type { Contact } from "@/types";
import { ContactDetailView } from "@/components/contacts/contact-detail-view";
import { ContactSidebar } from "./contact-sidebar";
import { MessageComposer } from "./message-composer";

const noop = () => {};

const composer = (conversationId: string) =>
  MessageComposer({
    conversationId,
    sessionExpired: false,
    onSend: noop,
    onSendMedia: noop,
    onSendInteractive: noop,
    onOpenTemplates: noop,
  });

const sidebar = (id: string | null) =>
  ContactSidebar({ contact: id ? ({ id } as Contact) : null });

// The detail view holds state, so call it from inside a render and keep the
// element tree it returns.
function detail(contactId: string | null) {
  let tree!: ReactElement<{ children: ReactElement[] }>;
  function Probe() {
    tree = ContactDetailView({
      contactId,
      open: true,
      onOpenChange: noop,
      onUpdated: noop,
    }) as typeof tree;
    return null;
  }
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <Probe />
    </NextIntlClientProvider>,
  );
  const [sheet, picker] = tree.props.children as ReactElement<{
    children: ReactElement<{ children: ReactElement }>;
  }>[];
  return { sheet, contents: sheet.props.children.props.children, picker };
}

describe("per-customer panel identity", () => {
  it("gives each conversation its own composer", () => {
    expect(composer("a").key).toBe("a");
    expect(composer("b").key).toBe("b");
  });

  it("gives each contact its own sidebar, so a note draft cannot follow", () => {
    expect(sidebar("a").key).toBe("a");
    expect(sidebar("b").key).toBe("b");
    expect(sidebar(null).key).toBe("none");
  });

  it("gives each contact its own detail view, so a note draft cannot follow", () => {
    for (const id of ["a", "b"]) {
      const view = detail(id);
      expect(view.contents.key).toBe(id);
      expect(view.picker.key).toBe(`templates-${id}`);
      // The dialog itself is never remounted, so it keeps its open animation.
      expect(view.sheet.key).toBeNull();
    }
    expect(detail(null).contents.key).toBe("none");
  });
});
