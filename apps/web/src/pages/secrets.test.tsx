import { beforeEach, describe, expect, test } from "bun:test";
import { isReservedEnvName } from "@holographic-donkey/protocol";
import { api } from "../api.ts";
import {
  button,
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
  step,
  typeInto,
} from "../test-dom.tsx";
import { SecretsEditor } from "./secrets.tsx";

setupDom();

const path = "/api/projects/proj-1/secrets";
const at = "2026-12-10T00:00:00Z";
const list = (...names: string[]) => ({
  status: 200,
  body: {
    secrets: names.map((name) => ({
      name,
      updatedAt: at,
      reserved: isReservedEnvName(name),
    })),
  },
});

let net: FakeFetch;
let prompts = 0;
beforeEach(() => {
  net = resetNetwork();
  prompts = 0;
  api.onReauthRequired = async () => {
    prompts++;
    return true;
  };
});

function inputs(page: Element) {
  const [name, value] = page.querySelectorAll<HTMLInputElement>("form input");
  if (!name || !value) throw new Error("no secret form");
  return { name, value };
}

/** The page's text and the value of each of its fields. */
function shown(page: Element) {
  const fields = [...page.querySelectorAll("input")].map(
    (input) => input.value,
  );
  return [page.textContent, ...fields].join("\n");
}

function row(page: Element, name: string) {
  const found = [...page.querySelectorAll("li")].find(
    (li) => li.querySelector("code")?.textContent === name,
  );
  if (!found) throw new Error(`no row ${name}`);
  return found;
}

describe("secrets editor", () => {
  test("adds, replaces, and deletes secrets, and never shows a value", async () => {
    net.answer(`GET ${path}`, list("NPM_TOKEN"));
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    expect(inputs(page).value.type).toBe("password");

    // Add.
    const added = "added-value-not-real";
    net.answer(`PUT ${path}/DEPLOY_KEY`, {
      status: 200,
      body: { secret: { name: "DEPLOY_KEY", updatedAt: at } },
    });
    net.answer(`GET ${path}`, list("DEPLOY_KEY", "NPM_TOKEN"));
    await step(() => {
      typeInto(inputs(page).name, "DEPLOY_KEY");
      typeInto(inputs(page).value, added);
    });
    await step(() => button(page, "Save").click());
    await settle();
    expect(net.sent(`PUT ${path}/DEPLOY_KEY`)[0]?.body).toEqual({
      value: added,
    });
    expect(prompts).toBe(1);
    expect(inputs(page).value.value).toBe("");
    expect(shown(page)).not.toContain(added);
    expect(page.querySelector('[role="status"]')?.textContent).toContain(
      "Saved DEPLOY_KEY",
    );
    expect(row(page, "DEPLOY_KEY")).toBeDefined();

    // Replace: the row's button picks the name, and the value starts empty.
    const replaced = "replaced-value-not-real";
    await step(() => button(row(page, "NPM_TOKEN"), "Replace").click());
    expect(inputs(page).name.value).toBe("NPM_TOKEN");
    expect(inputs(page).value.value).toBe("");
    net.answer(`PUT ${path}/NPM_TOKEN`, {
      status: 200,
      body: { secret: { name: "NPM_TOKEN", updatedAt: at } },
    });
    net.answer(`GET ${path}`, list("DEPLOY_KEY", "NPM_TOKEN"));
    await step(() => typeInto(inputs(page).value, replaced));
    await step(() => button(page, "Save").click());
    await settle();
    expect(net.sent(`PUT ${path}/NPM_TOKEN`)[0]?.body).toEqual({
      value: replaced,
    });
    expect(shown(page)).not.toContain(replaced);

    // Delete.
    net.answer(`DELETE ${path}/DEPLOY_KEY`, { status: 204 });
    net.answer(`GET ${path}`, list("NPM_TOKEN"));
    await step(() => button(row(page, "DEPLOY_KEY"), "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${path}/DEPLOY_KEY`)).toHaveLength(1);
    expect(page.textContent).not.toContain("DEPLOY_KEY");
  });

  test("marks a secret with a reserved name, and lets the user delete it", async () => {
    net.answer(`GET ${path}`, list("NPM_TOKEN", "PS1"));
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    const mark = "Not sent to husks: this name is reserved.";
    expect(row(page, "PS1").textContent).toContain(mark);
    expect(row(page, "NPM_TOKEN").textContent).not.toContain(mark);
    // The server refuses a new value for the name, so only Delete is offered.
    expect(() => button(row(page, "PS1"), "Replace")).toThrow();
    button(row(page, "NPM_TOKEN"), "Replace");

    net.answer(`DELETE ${path}/PS1`, { status: 204 });
    net.answer(`GET ${path}`, list("NPM_TOKEN"));
    await step(() => button(row(page, "PS1"), "Delete").click());
    await settle();
    expect(net.sent(`DELETE ${path}/PS1`)).toHaveLength(1);
    expect(page.textContent).not.toContain(mark);
  });

  test("keeps the value and shows the reason when the server refuses it", async () => {
    net.answer(`GET ${path}`, list());
    const page = await render(<SecretsEditor path={path} about="About." />);
    await settle();
    net.answer(`PUT ${path}/HD_TOKEN`, {
      status: 400,
      body: { error: { code: "reserved-name", message: "Reserved." } },
    });
    await step(() => {
      typeInto(inputs(page).name, "HD_TOKEN");
      typeInto(inputs(page).value, "kept-value-not-real");
    });
    await step(() => button(page, "Save").click());
    await settle();
    expect(page.querySelector('[role="alert"]')?.textContent).toContain(
      "That name is reserved.",
    );
    expect(inputs(page).value.value).toBe("kept-value-not-real");
    expect(page.querySelector('[role="status"]')).toBeNull();
  });
});
