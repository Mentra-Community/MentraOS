import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { SecretDialog } from "./components/secret-dialog";
import { byText, cleanup, click, find, findAll, render, setupDom, teardownDom } from "./test-dom";

beforeAll(setupDom);
afterAll(teardownDom);
afterEach(cleanup);

const SECRET = "mws_SYNTHETIC0000000000000000000000000000000000";

describe("the one-time secret dialog", () => {
  test("is a modal that holds the value until Done: no close button, Escape and the backdrop leave it open", async () => {
    const done = mock(() => {});
    await render(
      <SecretDialog
        title="Copy the client secret for Paperwork"
        description="This is the only time it is shown."
        details={[{ label: "Client ID", value: "mwc_paperwork" }]}
        secretLabel="Client secret"
        secret={SECRET}
        copyLabel="Copy secret"
        onDone={done}
      />,
    );
    const dialog = find<HTMLDialogElement>("dialog");
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("mwc_paperwork");
    expect(dialog.textContent).toContain(SECRET);
    expect(findAll("button", dialog).map(button => button.textContent!.trim())).toEqual(["Copy secret", "Done"]);

    await act(async () => void dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    await click(dialog);
    expect(dialog.open).toBe(true);
    expect(done).not.toHaveBeenCalled();

    await click(byText("Done", "button", dialog));
    expect(done).toHaveBeenCalledTimes(1);
  });
});
