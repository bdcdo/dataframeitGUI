// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useFullscreen } from "@/hooks/useFullscreen";

const press = (key: string, init: KeyboardEventInit = {}) =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, ...init }));
  });

describe("useFullscreen — atalhos", () => {
  it("Ctrl+Shift+F alterna; Esc só sai", () => {
    const { result } = renderHook(() => useFullscreen());
    press("Escape");
    expect(result.current.isFullscreen).toBe(false);

    press("F", { ctrlKey: true, shiftKey: true });
    expect(result.current.isFullscreen).toBe(true);
    press("Escape");
    expect(result.current.isFullscreen).toBe(false);

    act(() => result.current.toggleFullscreen());
    expect(result.current.isFullscreen).toBe(true);
    press("F", { ctrlKey: true, shiftKey: true });
    expect(result.current.isFullscreen).toBe(false);
  });
});
