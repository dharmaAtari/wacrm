// React discards a component's state, and ignores late setState calls, when
// its key changes. These pin the key of every panel that holds per-customer
// state, so nothing typed or fetched for one customer can show under another.
import { describe, expect, it } from "vitest";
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

const detail = (contactId: string | null) =>
  ContactDetailView({ contactId, open: true, onOpenChange: noop, onUpdated: noop });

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
    expect(detail("a").key).toBe("a");
    expect(detail("b").key).toBe("b");
    expect(detail(null).key).toBe("none");
  });
});
