import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The unit suite runs in Node without a DOM renderer, so this drives the hook
 * through a minimal useState harness (as in use-ticket-check-in.test.ts).
 */
const harness = vi.hoisted(() => ({ slots: [] as unknown[], slot: 0, rerender: () => {} }));

vi.mock("react", () => ({
  useState<T>(initial: T | (() => T)) {
    const index = harness.slot++;
    if (!(index in harness.slots)) harness.slots[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    const set = (value: T) => {
      harness.slots[index] = value;
      harness.rerender();
    };
    return [harness.slots[index] as T, set];
  },
}));

const { useRegistrationDialog } = await import("@/components/event/useRegistrationDialog");

/** Renders the hook with the event's current "full" state; `refresh(full)` is a page refresh. */
function renderDialog(full: boolean) {
  const event = { full };
  return renderHook(() => useRegistrationDialog(event.full), (nextFull: boolean) => {
    event.full = nextFull;
  });
}

function renderHook<T, A>(hook: () => T, update: (arg: A) => void) {
  const view = { result: undefined as T };
  const render = () => {
    harness.slot = 0;
    view.result = hook();
  };
  harness.rerender = render;
  render();
  return {
    get dialog() {
      return view.result;
    },
    refresh(arg: A) {
      update(arg);
      render();
    },
  };
}

beforeEach(() => {
  harness.slots = [];
  harness.slot = 0;
});

describe("useRegistrationDialog", () => {
  it("keeps the register variant when the guest's save fills the event", () => {
    const view = renderDialog(false);
    view.dialog.openDialog();
    expect(view.dialog.open).toBe(true);
    expect(view.dialog.full).toBe(false);
    // The guest took the last place; the refresh after the save marks the event full.
    view.refresh(true);
    expect(view.dialog.open).toBe(true);
    expect(view.dialog.full).toBe(false);
  });

  it("keeps the variant through the closing animation", () => {
    const view = renderDialog(false);
    view.dialog.openDialog();
    view.refresh(true);
    view.dialog.setOpen(false);
    expect(view.dialog.open).toBe(false);
    expect(view.dialog.full).toBe(false);
  });

  it("opens again as the waitlist once the event is full", () => {
    const view = renderDialog(false);
    view.dialog.openDialog();
    view.refresh(true);
    view.dialog.setOpen(false);
    view.dialog.openDialog();
    expect(view.dialog.full).toBe(true);
  });

  it("shows the waitlist variant for an event that is already full", () => {
    const view = renderDialog(true);
    expect(view.dialog.full).toBe(true);
    view.dialog.openDialog();
    expect(view.dialog.full).toBe(true);
    view.refresh(true);
    expect(view.dialog.full).toBe(true);
  });

  it("follows the event's state before the dialog is first opened", () => {
    const view = renderDialog(false);
    view.refresh(true);
    expect(view.dialog.full).toBe(true);
    view.dialog.openDialog();
    expect(view.dialog.full).toBe(true);
  });
});
