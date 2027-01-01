import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useFormFactor } from "@/platform/formFactor";
import { setLocale, tx } from "@/platform/i18n";
import { ContextMenuHost, Menu, MenuList, hideContextMenu, showContextMenu, type MenuItem } from "./Menu";

const items: MenuItem[] = [{ id: "one", label: "Copy", run: () => {} }];

afterEach(() => {
  act(() => hideContextMenu());
});

describe("Menu names", () => {
  it("keep their English text in English", () => {
    render(<Menu open onClose={() => {}} anchor={{ x: 0, y: 0 }} items={items} aria-label="Recent Searches" />);
    expect(screen.getByRole("menu", { name: "Recent Searches" })).toBeInTheDocument();
  });

  describe("in Italian", () => {
    beforeAll(async () => {
      await setLocale("it");
    });
    afterAll(async () => {
      await setLocale("en");
    });

    it("translate the name of a dropdown menu", () => {
      render(<Menu open onClose={() => {}} anchor={{ x: 0, y: 0 }} items={items} aria-label="Recent Searches" />);
      expect(screen.getByRole("menu", { name: "Ricerche recenti" })).toBeInTheDocument();
    });

    it("translate the name of the context menu", () => {
      render(<ContextMenuHost />);
      act(() => showContextMenu({ x: 0, y: 0 }, items));
      expect(screen.getByRole("menu", { name: "Menu contestuale" })).toBeInTheDocument();
    });

    it("translate the title of a context menu, but not one the user wrote", () => {
      render(<ContextMenuHost />);
      act(() => showContextMenu({ x: 0, y: 0 }, items, { title: "Switch Scheme" }));
      expect(screen.getByRole("menu", { name: "Cambia schema" })).toBeInTheDocument();
      // A Quick List named "Build": the catalog has "Compila" for it.
      act(() => showContextMenu({ x: 0, y: 0 }, items, { title: "Build", verbatimTitle: true }));
      expect(screen.getByRole("menu", { name: "Build" })).toBeInTheDocument();
    });

    it("keep a name given as written, though the catalog has it", () => {
      render(
        <>
          <MenuList items={items} onDone={() => {}} aria-label="Build" verbatimLabel />
          <Menu open onClose={() => {}} anchor={{ x: 0, y: 0 }} items={items} aria-label="Run" verbatimLabel />
        </>,
      );
      expect(screen.getByRole("menu", { name: "Build" })).toBeInTheDocument();
      expect(screen.getByRole("menu", { name: "Run" })).toBeInTheDocument();
    });

    it("name a phone's submenu as its row shows it", () => {
      const { formFactor, touch } = useFormFactor.getState();
      act(() => useFormFactor.setState({ formFactor: "phone", touch: true }));
      try {
        render(<MenuList items={[{ label: "Build", verbatim: true, submenu: items }]} onDone={() => {}} />);
        fireEvent.click(screen.getByRole("menuitem", { name: "Build" }));
        expect(screen.getByRole("menu", { name: "Build" })).toBeInTheDocument();
      } finally {
        act(() => useFormFactor.setState({ formFactor, touch }));
      }
    });

    it("keep a name the caller already translated, and text that is not in the catalog", () => {
      render(
        <>
          <MenuList items={items} onDone={() => {}} aria-label={tx("Search context")} />
          <MenuList items={items} onDone={() => {}} aria-label="feature/login-form" />
        </>,
      );
      expect(screen.getByRole("menu", { name: "Contesto di ricerca" })).toBeInTheDocument();
      expect(screen.getByRole("menu", { name: "feature/login-form" })).toBeInTheDocument();
    });
  });
});
