import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { ReactNode } from "react";
import { act, create } from "react-test-renderer";
import type { ReactTestInstance, ReactTestRenderer } from "react-test-renderer";

import {
  CAPTION_TRANSLATION_MODE_STORAGE_KEY,
  resetCaptionTranslationState,
} from "@/lib/captions";

const originalDropdownMenu = {
  ...(await import("../src/components/ui/dropdown-menu")),
};

afterAll(() => {
  mock.module("../src/components/ui/dropdown-menu", () => originalDropdownMenu);
});

mock.module("../src/components/ui/dropdown-menu", () => ({
  ...originalDropdownMenu,
  DropdownMenu: ({ children }: { children: ReactNode }) => (
    <div data-testid="dropdown-root">{children}</div>
  ),
  DropdownMenuContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="dropdown-content">{children}</div>
  ),
  DropdownMenuItem: ({
    children,
    onSelect,
  }: {
    children: ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" data-testid="dropdown-item" onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => (
    <div data-testid="dropdown-label">{children}</div>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => (
    <div data-testid="dropdown-trigger">{children}</div>
  ),
}));

const { CAPTION_TRANSLATION_OPTIONS, CaptionTranslationToggle } =
  await import("../src/components/CaptionTranslationToggle");

const { EnglishCaption } = await import("../src/components/EnglishCaption");

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

const previousLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage"
);

function installMockStorage() {
  const store = new Map<string, string>();

  const storage: Storage = {
    clear: () => {
      store.clear();
    },
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
}

function restoreGlobals() {
  if (previousWindow) {
    Object.defineProperty(globalThis, "window", previousWindow);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }

  if (previousLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
  } else {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
}

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (child instanceof Object ? textOf(child) : child))
    .join("");
}

describe("CaptionTranslationToggle and live caption synchronization", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    resetCaptionTranslationState();
    installMockStorage();
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }

    clearMocks();
    resetCaptionTranslationState();
    restoreGlobals();
  });

  test("switches between EN, 繁體中文, EN ↔ 繁中, and Off, persisting selection with zero em dashes", async () => {
    for (const option of CAPTION_TRANSLATION_OPTIONS) {
      expect(option.buttonLabel).not.toContain("—");
      expect(option.menuLabel).not.toContain("—");
      expect(option.description).not.toContain("—");
      expect(option.tooltip).not.toContain("—");
    }

    await act(async () => {
      renderer = create(<CaptionTranslationToggle />);
    });

    const getTriggerButton = () =>
      renderer?.root
        .findByProps({ "data-testid": "dropdown-trigger" })
        .findByType("button");

    const getMenuItems = () =>
      renderer?.root.findAllByProps({ "data-testid": "dropdown-item" }) ?? [];

    expect(textOf(getTriggerButton()!)).toBe("EN");
    expect(getTriggerButton()?.props.title).toBe(
      "Translate foreign speech to English"
    );
    expect(getTriggerButton()?.props["data-variant"]).toBe("outline");

    // Select Traditional Chinese ("zh-TW")
    await act(async () => {
      getMenuItems()[1]?.props.onClick();
    });

    expect(textOf(getTriggerButton()!)).toBe("繁體中文");
    expect(getTriggerButton()?.props["data-variant"]).toBe("info-outline");
    expect(getTriggerButton()?.props.className).toContain("bg-info/10");
    expect(localStorage.getItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY)).toBe(
      "zh-TW"
    );

    // Select Both ("both")
    await act(async () => {
      getMenuItems()[2]?.props.onClick();
    });

    expect(textOf(getTriggerButton()!)).toBe("EN ↔ 繁中");
    expect(getTriggerButton()?.props["data-variant"]).toBe("info-outline");
    expect(getTriggerButton()?.props.className).toContain("bg-info/10");
    expect(localStorage.getItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY)).toBe(
      "both"
    );

    // Select Off ("off")
    await act(async () => {
      getMenuItems()[3]?.props.onClick();
    });

    expect(textOf(getTriggerButton()!)).toBe("Off");
    expect(getTriggerButton()?.props["data-variant"]).toBe("muted-outline");
    expect(getTriggerButton()?.props.className).toContain(
      "text-muted-foreground"
    );
    expect(localStorage.getItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY)).toBe(
      "off"
    );
  });

  test("toggling mode updates Live and Past Meeting captions in sync with proper lang attributes", async () => {
    mockIPC((_cmd, args) => {
      const payload = args as {
        language: string;
        targetLanguage: string;
        text: string;
      };

      if (payload.targetLanguage === "zh-TW") {
        return "嘿 Luke，你聽得到我們嗎？";
      }

      return "Hello, please check the quote.";
    });

    await act(async () => {
      renderer = create(
        <div>
          <CaptionTranslationToggle />
          <div data-testid="live-caption">
            <EnglishCaption text="你好。Hey Luke, can you hear us?" live />
          </div>
          <div data-testid="past-caption">
            <EnglishCaption text="Hey Luke, can you hear us?" />
          </div>
        </div>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const getMenuItems = () =>
      renderer?.root.findAllByProps({ "data-testid": "dropdown-item" }) ?? [];

    const getSpans = (testId: string) =>
      renderer?.root
        .findByProps({ "data-testid": testId })
        .findAllByType("span") ?? [];

    // Default "en" mode: mixed live line translates Chinese -> EN; pure English past line stays hidden.
    expect(
      getSpans("live-caption").map((s) => [s.props.lang, textOf(s)])
    ).toEqual([["en", "Hello, please check the quote."]]);
    expect(getSpans("past-caption")).toHaveLength(0);

    // Switch to "zh-TW": both views immediately switch to Traditional Chinese with lang="zh-Hant".
    await act(async () => {
      getMenuItems()[1]?.props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      getSpans("live-caption").map((s) => [s.props.lang, textOf(s)])
    ).toEqual([["zh-Hant", "嘿 Luke，你聽得到我們嗎？"]]);
    expect(
      getSpans("past-caption").map((s) => [s.props.lang, textOf(s)])
    ).toEqual([["zh-Hant", "嘿 Luke，你聽得到我們嗎？"]]);

    // Switch to "both": mixed live line renders both cached EN and zh-TW immediately; pure English renders zh-TW.
    await act(async () => {
      getMenuItems()[2]?.props.onClick();
    });

    expect(
      getSpans("live-caption").map((s) => [s.props.lang, textOf(s)])
    ).toEqual([
      ["en", "Hello, please check the quote."],
      ["zh-Hant", "嘿 Luke，你聽得到我們嗎？"],
    ]);
    expect(
      getSpans("past-caption").map((s) => [s.props.lang, textOf(s)])
    ).toEqual([["zh-Hant", "嘿 Luke，你聽得到我們嗎？"]]);

    // Switch to "off": hides all inline translations immediately.
    await act(async () => {
      getMenuItems()[3]?.props.onClick();
    });

    expect(getSpans("live-caption")).toHaveLength(0);
    expect(getSpans("past-caption")).toHaveLength(0);
  });
});
