import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { tx, useI18n } from "@/platform/i18n";
import { bootPhone } from "./boot";
import { PhoneBrand } from "./connections";

const mountWindowRoot = vi.hoisted(() => vi.fn());
vi.mock("../windowBoot", () => ({ mountWindowRoot }));
vi.mock("./PhoneGate", () => ({ PhoneGate: () => null }));
vi.mock("./devEval", () => ({ installPhoneEval: () => {} }));

it("names the app on the screens before a project brings its language", async () => {
  bootPhone();
  expect(mountWindowRoot).toHaveBeenCalledOnce();
  await vi.waitFor(() =>
    expect(tx("Keep OpenIDEA running. P2P shares the desktop’s open projects and unsaved edits.")).toBe(
      "Keep IBLOpenIdea running. P2P shares the desktop’s open projects and unsaved edits.",
    ),
  );
  expect(useI18n.getState().locale).toBe("en");
});

it("shows the app's name beside its mark", () => {
  expect(render(<PhoneBrand />).container).toHaveTextContent(/^IBLOpenIdea$/);
});
