#!/usr/bin/env node
/**
 * MCP Browser Server for React Native Web
 * 
 * This server is specifically designed to work with React Native Web applications,
 * which use mousedown/mouseup gesture responder events instead of standard click events.
 * 
 * Key features:
 * - Uses coordinate-based clicks with page.mouse API
 * - Finds elements by CSS selector, text content, or testID
 * - Dispatches proper mousedown/mouseup/click event sequence
 * - Works reliably with Pressable, TouchableOpacity, and other RNW components
 * - Multi-tab support with persistent browser sessions
 * - Screenshot capability with base64 image return
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, type Browser, type Page, type BrowserContext } from "playwright";

// ============================================================================
// GLOBAL STATE - Multi-tab support
// ============================================================================

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let pages: Page[] = [];
let currentPageIndex: number = 0;

// Viewport configuration
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Get the current active page
 */
function getCurrentPage(): Page | null {
  return pages[currentPageIndex] || null;
}

/**
 * Ensure browser is running and return the current page
 */
async function ensureBrowser(): Promise<Page> {
  if (!browser) {
    browser = await chromium.launch({ headless: false });
    context = await browser.newContext({
      viewport: DEFAULT_VIEWPORT,
    });
    // Create initial page
    const initialPage = await context.newPage();
    pages = [initialPage];
    currentPageIndex = 0;
  }
  
  // If no pages exist, create one
  if (pages.length === 0 && context) {
    const newPage = await context.newPage();
    pages = [newPage];
    currentPageIndex = 0;
  }
  
  return pages[currentPageIndex];
}

/**
 * Close the entire browser session
 */
async function closeBrowser(): Promise<void> {
  if (browser) {
    await browser.close();
    browser = null;
    context = null;
    pages = [];
    currentPageIndex = 0;
  }
}

/**
 * Create a new tab and optionally navigate to a URL
 */
async function createNewTab(url?: string): Promise<{ index: number; page: Page }> {
  await ensureBrowser();
  
  if (!context) {
    throw new Error("Browser context not available");
  }
  
  const newPage = await context.newPage();
  pages.push(newPage);
  const newIndex = pages.length - 1;
  currentPageIndex = newIndex;
  
  if (url) {
    await newPage.goto(url, { waitUntil: "domcontentloaded" });
    await newPage.waitForTimeout(500);
  }
  
  return { index: newIndex, page: newPage };
}

/**
 * Switch to a specific tab by index
 */
async function selectTab(index: number): Promise<Page> {
  if (index < 0 || index >= pages.length) {
    throw new Error(`Invalid tab index: ${index}. Available tabs: 0-${pages.length - 1}`);
  }
  
  currentPageIndex = index;
  const page = pages[index];
  
  // Bring the tab to front
  await page.bringToFront();
  
  return page;
}

/**
 * Close a specific tab by index
 */
async function closeTab(index?: number): Promise<void> {
  const targetIndex = index ?? currentPageIndex;
  
  if (targetIndex < 0 || targetIndex >= pages.length) {
    throw new Error(`Invalid tab index: ${targetIndex}`);
  }
  
  const pageToClose = pages[targetIndex];
  await pageToClose.close();
  pages.splice(targetIndex, 1);
  
  // Adjust current index if needed
  if (pages.length === 0) {
    currentPageIndex = 0;
  } else if (currentPageIndex >= pages.length) {
    currentPageIndex = pages.length - 1;
  } else if (targetIndex < currentPageIndex) {
    currentPageIndex--;
  }
}

/**
 * Take a screenshot and return as base64
 */
async function takeScreenshot(options: {
  selector?: string;
  fullPage?: boolean;
}): Promise<{ base64: string; mimeType: string }> {
  const page = await ensureBrowser();
  
  let buffer: Buffer;
  
  if (options.selector) {
    const element = page.locator(options.selector);
    await element.first().waitFor({ state: "visible", timeout: 5000 });
    buffer = await element.first().screenshot({ type: "png" });
  } else {
    buffer = await page.screenshot({
      type: "png",
      fullPage: options.fullPage ?? false,
    });
  }
  
  return {
    base64: buffer.toString("base64"),
    mimeType: "image/png",
  };
}

/**
 * Find an element using various strategies optimized for React Native Web
 */
async function findElement(
  page: Page,
  selector: string,
  findBy: "css" | "text" | "testid" | "role" = "css"
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  try {
    let element;
    
    switch (findBy) {
      case "text":
        // Find by visible text content
        element = page.getByText(selector, { exact: false });
        break;
      case "testid":
        // Find by data-testid or testID (React Native Web converts testID to data-testid)
        element = page.locator(`[data-testid="${selector}"]`);
        break;
      case "role":
        // Find by ARIA role
        element = page.getByRole(selector as any);
        break;
      case "css":
      default:
        element = page.locator(selector);
        break;
    }

    // Wait for element to be visible (with timeout)
    await element.first().waitFor({ state: "visible", timeout: 5000 });
    
    const box = await element.first().boundingBox();
    return box;
  } catch (error) {
    console.error(`Element not found: ${selector} (${findBy})`, error);
    return null;
  }
}

/**
 * Perform a React Native Web compatible click
 * Uses coordinate-based mouse events instead of synthetic click
 */
async function rnwClick(
  page: Page,
  x: number,
  y: number,
  options: { button?: "left" | "right" | "middle"; delay?: number } = {}
): Promise<void> {
  const { button = "left", delay = 50 } = options;
  
  // Move to position
  await page.mouse.move(x, y);
  
  // Small delay to ensure position is registered
  await new Promise(resolve => setTimeout(resolve, 10));
  
  // Perform mousedown -> mouseup sequence (this is what RNW listens for)
  await page.mouse.down({ button });
  
  // Optional delay between down and up (simulates real click)
  if (delay > 0) {
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  
  await page.mouse.up({ button });
}

/**
 * Get a simplified snapshot of interactive elements on the page
 * This is more useful for RNW apps than the accessibility tree
 */
async function getPageSnapshot(page: Page): Promise<string> {
  const snapshot = await page.evaluate(() => {
    const elements: Array<{
      tag: string;
      text: string;
      testId: string | null;
      role: string | null;
      rect: { x: number; y: number; width: number; height: number };
      clickable: boolean;
    }> = [];

    // Find all potentially interactive elements
    const interactiveSelectors = [
      '[data-testid]',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="menuitem"]',
      'button',
      'a',
      'input',
      'textarea',
      'select',
      '[onclick]',
      '[tabindex]',
    ];

    const allElements = document.querySelectorAll(interactiveSelectors.join(', '));
    
    allElements.forEach((el, index) => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return; // Skip invisible elements
      
      const htmlEl = el as HTMLElement;
      elements.push({
        tag: el.tagName.toLowerCase(),
        text: (htmlEl.innerText || htmlEl.textContent || '').slice(0, 100).trim(),
        testId: el.getAttribute('data-testid'),
        role: el.getAttribute('role'),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        clickable: true,
      });
    });

    // Also find text elements that might be clickable in RNW
    const textElements = document.querySelectorAll('div[style*="cursor: pointer"], div[style*="cursor:pointer"]');
    textElements.forEach((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      
      const htmlEl = el as HTMLElement;
      const text = (htmlEl.innerText || '').slice(0, 100).trim();
      if (text && !elements.some(e => e.text === text)) {
        elements.push({
          tag: 'div',
          text,
          testId: el.getAttribute('data-testid'),
          role: el.getAttribute('role'),
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          clickable: true,
        });
      }
    });

    return elements;
  });

  // Format as YAML-like structure for readability
  let output = `Page URL: ${page.url()}\nPage Title: ${await page.title()}\n\nInteractive Elements (${snapshot.length}):\n`;
  
  snapshot.forEach((el, index) => {
    output += `\n[${index}] ${el.tag}`;
    if (el.testId) output += ` testid="${el.testId}"`;
    if (el.role) output += ` role="${el.role}"`;
    output += `\n    text: "${el.text}"`;
    output += `\n    position: (${el.rect.x}, ${el.rect.y}) size: ${el.rect.width}x${el.rect.height}`;
    output += `\n    center: (${Math.round(el.rect.x + el.rect.width / 2)}, ${Math.round(el.rect.y + el.rect.height / 2)})`;
  });

  return output;
}

/**
 * Get session status information
 */
function getSessionStatus(): {
  isRunning: boolean;
  tabCount: number;
  currentTabIndex: number;
  currentUrl: string | null;
  viewport: { width: number; height: number };
} {
  const currentPage = getCurrentPage();
  
  return {
    isRunning: browser !== null,
    tabCount: pages.length,
    currentTabIndex: currentPageIndex,
    currentUrl: currentPage?.url() || null,
    viewport: DEFAULT_VIEWPORT,
  };
}

// ============================================================================
// TOOL DEFINITIONS
// ============================================================================

const tools: Tool[] = [
  // Navigation tools
  {
    name: "rnw_navigate",
    description: "Navigate to a URL in the browser. Creates a browser session if none exists.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The URL to navigate to",
        },
      },
      required: ["url"],
    },
  },
  
  // Snapshot and Screenshot tools
  {
    name: "rnw_snapshot",
    description: "Get a text snapshot of interactive elements on the page. Returns element positions that can be used for clicking.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "rnw_screenshot",
    description: "Take a screenshot of the current page or a specific element. Returns a base64-encoded PNG image that can be viewed by AI agents.",
    inputSchema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description: "Optional CSS selector to screenshot a specific element instead of the full viewport",
        },
        fullPage: {
          type: "boolean",
          description: "Whether to capture the full scrollable page (default: false, captures viewport only)",
        },
      },
      required: [],
    },
  },
  
  // Click and interaction tools
  {
    name: "rnw_click",
    description: "Click on an element using React Native Web compatible mouse events. Can find element by CSS selector, text content, testID, or exact coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description: "CSS selector, text content, or testID to find the element",
        },
        findBy: {
          type: "string",
          enum: ["css", "text", "testid", "coordinates"],
          description: "How to find the element. Use 'coordinates' to click at exact x,y position.",
        },
        x: {
          type: "number",
          description: "X coordinate (only used when findBy is 'coordinates')",
        },
        y: {
          type: "number",
          description: "Y coordinate (only used when findBy is 'coordinates')",
        },
      },
      required: [],
    },
  },
  {
    name: "rnw_type",
    description: "Type text into a focused element or find an element and type into it",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Text to type",
        },
        selector: {
          type: "string",
          description: "Optional: CSS selector to find the element first",
        },
        findBy: {
          type: "string",
          enum: ["css", "testid"],
          description: "How to find the element",
        },
        pressEnter: {
          type: "boolean",
          description: "Press Enter after typing",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "rnw_scroll",
    description: "Scroll the page or a specific element",
    inputSchema: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          enum: ["up", "down", "left", "right"],
          description: "Direction to scroll",
        },
        amount: {
          type: "number",
          description: "Amount to scroll in pixels (default: 300)",
        },
        selector: {
          type: "string",
          description: "Optional: CSS selector of element to scroll within",
        },
      },
      required: ["direction"],
    },
  },
  {
    name: "rnw_wait",
    description: "Wait for a specified time or for an element to appear",
    inputSchema: {
      type: "object",
      properties: {
        time: {
          type: "number",
          description: "Time to wait in milliseconds",
        },
        selector: {
          type: "string",
          description: "CSS selector to wait for",
        },
        findBy: {
          type: "string",
          enum: ["css", "text", "testid"],
          description: "How to find the element",
        },
      },
      required: [],
    },
  },
  {
    name: "rnw_press_key",
    description: "Press a keyboard key",
    inputSchema: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "Key to press (e.g., 'Enter', 'Tab', 'Escape', 'ArrowDown')",
        },
      },
      required: ["key"],
    },
  },
  {
    name: "rnw_evaluate",
    description: "Execute JavaScript in the browser context. Useful for advanced interactions or debugging.",
    inputSchema: {
      type: "object",
      properties: {
        script: {
          type: "string",
          description: "JavaScript code to execute",
        },
      },
      required: ["script"],
    },
  },
  
  // Tab management tools
  {
    name: "rnw_tabs_list",
    description: "List all open browser tabs with their index and URL",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "rnw_tabs_new",
    description: "Create a new browser tab and optionally navigate to a URL",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Optional URL to navigate to in the new tab",
        },
      },
      required: [],
    },
  },
  {
    name: "rnw_tabs_select",
    description: "Switch to a specific browser tab by index (0-based)",
    inputSchema: {
      type: "object",
      properties: {
        index: {
          type: "number",
          description: "The index of the tab to switch to (0-based)",
        },
      },
      required: ["index"],
    },
  },
  {
    name: "rnw_tabs_close",
    description: "Close a browser tab by index. If no index provided, closes the current tab.",
    inputSchema: {
      type: "object",
      properties: {
        index: {
          type: "number",
          description: "Optional index of the tab to close. Defaults to current tab.",
        },
      },
      required: [],
    },
  },
  
  // Session management tools
  {
    name: "rnw_session_status",
    description: "Get the current browser session status including whether browser is running, number of tabs, current tab info, and viewport size.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "rnw_close",
    description: "Close the browser and end the session",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
];

// ============================================================================
// TOOL HANDLERS
// ============================================================================

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
};

async function handleToolCall(
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  switch (name) {
    // Navigation
    case "rnw_navigate": {
      const pg = await ensureBrowser();
      const url = args.url as string;
      await pg.goto(url, { waitUntil: "domcontentloaded" });
      await pg.waitForTimeout(500); // Wait for RNW to render
      return {
        content: [{ type: "text", text: `Navigated to ${url}\n\n${await getPageSnapshot(pg)}` }],
      };
    }

    // Snapshots and screenshots
    case "rnw_snapshot": {
      const pg = await ensureBrowser();
      return {
        content: [{ type: "text", text: await getPageSnapshot(pg) }],
      };
    }

    case "rnw_screenshot": {
      const selector = args.selector as string | undefined;
      const fullPage = args.fullPage as boolean | undefined;
      
      const { base64, mimeType } = await takeScreenshot({
        selector,
        fullPage,
      });
      
      return {
        content: [
          { type: "image", data: base64, mimeType },
        ],
      };
    }

    // Click and interactions
    case "rnw_click": {
      const pg = await ensureBrowser();
      const selector = args.selector as string | undefined;
      const findBy = (args.findBy as string) || "css";
      
      let x: number, y: number;
      
      if (findBy === "coordinates") {
        x = args.x as number;
        y = args.y as number;
      } else if (selector) {
        const box = await findElement(pg, selector, findBy as any);
        if (!box) {
          return {
            content: [{ type: "text", text: `Error: Element not found: ${selector} (findBy: ${findBy})` }],
            isError: true,
          };
        }
        x = box.x + box.width / 2;
        y = box.y + box.height / 2;
      } else {
        return {
          content: [{ type: "text", text: "Error: Must provide either selector or coordinates" }],
          isError: true,
        };
      }
      
      await rnwClick(pg, x, y);
      await pg.waitForTimeout(300); // Wait for any animations/navigation
      
      return {
        content: [{ type: "text", text: `Clicked at (${Math.round(x)}, ${Math.round(y)})\n\n${await getPageSnapshot(pg)}` }],
      };
    }

    case "rnw_type": {
      const pg = await ensureBrowser();
      const text = args.text as string;
      const selector = args.selector as string | undefined;
      const findBy = (args.findBy as string) || "css";
      const pressEnter = args.pressEnter as boolean;

      if (selector) {
        const box = await findElement(pg, selector, findBy as any);
        if (!box) {
          return {
            content: [{ type: "text", text: `Error: Element not found: ${selector}` }],
            isError: true,
          };
        }
        // Click to focus
        await rnwClick(pg, box.x + box.width / 2, box.y + box.height / 2);
        await pg.waitForTimeout(100);
      }

      await pg.keyboard.type(text);
      
      if (pressEnter) {
        await pg.keyboard.press("Enter");
      }

      return {
        content: [{ type: "text", text: `Typed: "${text}"${pressEnter ? " + Enter" : ""}` }],
      };
    }

    case "rnw_scroll": {
      const pg = await ensureBrowser();
      const direction = args.direction as string;
      const amount = (args.amount as number) || 300;
      const selector = args.selector as string | undefined;

      let deltaX = 0, deltaY = 0;
      switch (direction) {
        case "up": deltaY = -amount; break;
        case "down": deltaY = amount; break;
        case "left": deltaX = -amount; break;
        case "right": deltaX = amount; break;
      }

      if (selector) {
        const box = await findElement(pg, selector, "css");
        if (box) {
          await pg.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        }
      }

      await pg.mouse.wheel(deltaX, deltaY);
      await pg.waitForTimeout(200);

      return {
        content: [{ type: "text", text: `Scrolled ${direction} by ${amount}px\n\n${await getPageSnapshot(pg)}` }],
      };
    }

    case "rnw_wait": {
      const pg = await ensureBrowser();
      const time = args.time as number | undefined;
      const selector = args.selector as string | undefined;
      const findBy = (args.findBy as string) || "css";

      if (time) {
        await pg.waitForTimeout(time);
        return {
          content: [{ type: "text", text: `Waited ${time}ms` }],
        };
      } else if (selector) {
        try {
          const box = await findElement(pg, selector, findBy as any);
          if (box) {
            return {
              content: [{ type: "text", text: `Element found: ${selector}` }],
            };
          }
        } catch {
          return {
            content: [{ type: "text", text: `Timeout waiting for: ${selector}` }],
            isError: true,
          };
        }
      }
      
      return {
        content: [{ type: "text", text: "No wait condition specified" }],
      };
    }

    case "rnw_press_key": {
      const pg = await ensureBrowser();
      const key = args.key as string;
      await pg.keyboard.press(key);
      return {
        content: [{ type: "text", text: `Pressed key: ${key}` }],
      };
    }

    case "rnw_evaluate": {
      const pg = await ensureBrowser();
      const script = args.script as string;
      try {
        const result = await pg.evaluate(script);
        return {
          content: [{ type: "text", text: `Result: ${JSON.stringify(result, null, 2)}` }],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error: ${error}` }],
          isError: true,
        };
      }
    }

    // Tab management
    case "rnw_tabs_list": {
      await ensureBrowser();
      
      const tabList = await Promise.all(
        pages.map(async (page, index) => {
          const url = page.url();
          const title = await page.title();
          const isCurrent = index === currentPageIndex;
          return `[${index}]${isCurrent ? " (active)" : ""} ${title || "(no title)"}\n    URL: ${url}`;
        })
      );
      
      return {
        content: [{ type: "text", text: `Open Tabs (${pages.length}):\n\n${tabList.join("\n\n")}` }],
      };
    }

    case "rnw_tabs_new": {
      const url = args.url as string | undefined;
      const { index, page } = await createNewTab(url);
      
      let response = `Created new tab [${index}]`;
      if (url) {
        response += ` and navigated to ${url}`;
      }
      response += `\n\n${await getPageSnapshot(page)}`;
      
      return {
        content: [{ type: "text", text: response }],
      };
    }

    case "rnw_tabs_select": {
      const index = args.index as number;
      const page = await selectTab(index);
      
      return {
        content: [{ type: "text", text: `Switched to tab [${index}]\n\n${await getPageSnapshot(page)}` }],
      };
    }

    case "rnw_tabs_close": {
      const index = args.index as number | undefined;
      const targetIndex = index ?? currentPageIndex;
      
      await closeTab(index);
      
      let response = `Closed tab [${targetIndex}]`;
      
      if (pages.length > 0) {
        response += `\n\nNow on tab [${currentPageIndex}]`;
        const currentPage = getCurrentPage();
        if (currentPage) {
          response += `\n\n${await getPageSnapshot(currentPage)}`;
        }
      } else {
        response += "\n\nNo tabs remaining. Browser session still active.";
      }
      
      return {
        content: [{ type: "text", text: response }],
      };
    }

    // Session management
    case "rnw_session_status": {
      const status = getSessionStatus();
      
      const statusText = `Browser Session Status:
  Running: ${status.isRunning ? "Yes" : "No"}
  Open Tabs: ${status.tabCount}
  Current Tab Index: ${status.currentTabIndex}
  Current URL: ${status.currentUrl || "(none)"}
  Viewport: ${status.viewport.width}x${status.viewport.height}`;
      
      return {
        content: [{ type: "text", text: statusText }],
      };
    }

    case "rnw_close": {
      await closeBrowser();
      return {
        content: [{ type: "text", text: "Browser closed. Session ended." }],
      };
    }

    default:
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
  }
}

// ============================================================================
// MCP SERVER SETUP
// ============================================================================

const server = new Server(
  {
    name: "mcp-rnw-browser",
    version: "2.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  
  try {
    const result = await handleToolCall(name, args as Record<string, unknown>);
    return result;
  } catch (error) {
    return {
      content: [{ type: "text", text: `Error: ${error}` }],
      isError: true,
    };
  }
});

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP RNW Browser Server v2.0.0 running on stdio");
  console.error("Features: Multi-tab support, Screenshots, Persistent sessions");
}

main().catch((error) => {
  console.error("Server error:", error);
  process.exit(1);
});
