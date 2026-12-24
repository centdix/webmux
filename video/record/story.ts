import type {
  AgentChatItem,
  AgentChatSession,
  PrEntry,
  ProjectWorktreeSnapshot,
} from "../../packages/api-contract/src";
import { DemoServer, pr, worktree } from "./server";
import { S, t, type Line, type Screen } from "./term";

export const TASK = "add-promo-codes";
export const PROMPT = "Add promo codes to the checkout. Write a plan first.";
export const DIFF_COMMENT = "Show the customer when it expired.";
export const CHAT_MESSAGE = "Show the discount in the order email too.";
export const TASK_ID = "11111111-1111-4111-8111-111111111111";
export const ROUNDING = "fix-cart-rounding";

const HINT: Line = [[S.dim, "  bypass permissions on (shift+tab to cycle)"]];
const tool = (name: string, args: string): Line => [
  [S.green, "● "],
  [S.bold, name],
  [S.plain, `(${args})`],
];
const say = (text: string): Line => [[S.plain, `● ${text}`]];
const sub = (text: string): Line => [[S.dim, `  └  ${text}`]];
const more = (text: string): Line => [[S.dim, `     ${text}`]];
const add = (line: number, text: string): Line => [[S.add, `     ${String(line).padStart(3)} + ${text}`]];
const del = (line: number, text: string): Line => [[S.del, `     ${String(line).padStart(3)} - ${text}`]];
const user = (text: string): Line => [[S.user, `> ${text}`]];
const userMore = (text: string): Line => [[S.user, `  ${text}`]];

export const L = {
  start: [user(PROMPT), []],
  explore: [
    [say("I'll look at how the checkout computes its total first."), []],
    [tool("Read", "src/checkout/totals.ts"), sub("Read 84 lines"), []],
    [tool("Search", 'pattern: "salePrice", path: "src"'), sub("Found 6 files"), []],
    [tool("Read", "src/checkout/CheckoutForm.tsx"), sub("Read 132 lines"), []],
    [tool("Write", "plan.md"), sub("Wrote 17 lines to plan.md"), []],
    [
      tool("Bash", 'webmux artifact add plan.md --title "Promo codes plan"'),
      sub("Added artifact: Promo codes plan"),
      [],
    ],
  ] as Line[][],
  planReady: [say("The plan is ready for your review in the Artifacts menu."), []],
  planReview: (comment: string): Line[] => [
    user("Comments on plan.md (line numbers are for the file as it is now):"),
    userMore("Line 9"),
    userMore("  Promo codes can be combined."),
    userMore(comment),
    [],
  ],
  planFixed: [
    say("Good call: one code per order. Updating the plan, then implementing it."),
    [],
    tool("Update", "plan.md"),
    sub("Added 1 line, removed 1 line"),
    del(9, "- Promo codes can be combined."),
    add(9, "- One promo code per order."),
    [],
  ],
  implement: [
    tool("Write", "src/checkout/promo.ts"),
    sub("Wrote 13 lines to src/checkout/promo.ts"),
    [],
    tool("Update", "src/checkout/totals.ts"),
    sub("Added 2 lines, removed 1 line"),
    del(31, "  return subtotal + shipping;"),
    add(31, "  const discount = promoDiscount(cart.promo, subtotal);"),
    add(32, "  return subtotal - discount + shipping;"),
    [],
    tool("Bash", "bun test checkout"),
    sub("18 pass"),
    more("0 fail"),
    [],
  ],
  readyForReview: [say("Tests pass. The changes are ready for review."), []],
  diffReview: [
    user("Comments on this branch, uncommitted changes included"),
    userMore("(git diff --merge-base origin/main):"),
    userMore("src/checkout/promo.ts [L10]"),
    userMore('  +    throw new Error("expired");'),
    userMore(DIFF_COMMENT),
    [],
  ],
  diffFixed: [
    say("I'll put the expiry date in the error message."),
    [],
    tool("Update", "src/checkout/promo.ts"),
    sub("Added 1 line, removed 1 line"),
    del(10, '    throw new Error("expired");'),
    add(10, "    throw new Error(`Expired on ${formatDate(promo.expiresAt)}`);"),
    [],
  ],
  runServer: [
    say("Done. Starting the dev server so you can try it."),
    [],
    tool("Bash", "webmux pane add web -- 'PORT=$(webmux port get web) bun run dev'"),
  ],
  serverUp: [sub("web is running"), [], say("The shop is running with promo codes. Try SAVE10 at the checkout."), []],
};

export const devServer: Line[] = [
  t("$ PORT=$(webmux port get web) bun run dev", S.dim),
  [],
  [
    [S.green, "  VITE v7.3.0"],
    [S.dim, "  ready in 412 ms"],
  ],
  [],
  [
    [S.green, "  ➜"],
    [S.bold, "  Local:   "],
    [S.blue, "http://localhost:4101/"],
  ],
  [],
];
export const devRequests: Line[] = [
  [
    [S.dim, "10:02:11 "],
    [S.blue, "[vite] "],
    [S.green, "page reload "],
    [S.dim, "src/checkout/promo.ts"],
  ],
  [
    [S.dim, "10:02:14 "],
    [S.plain, "GET  /checkout "],
    [S.green, "200"],
  ],
  [
    [S.dim, "10:02:19 "],
    [S.plain, "POST /api/promo "],
    [S.green, "200"],
  ],
];

export const PLAN = `# Promo codes in the checkout

Customers enter a code at the checkout and see the discount before paying.

## Rules

- A code takes a percentage or a fixed amount off.
- Expired codes show a clear error.
- Promo codes can be combined.
- Shipping is never discounted.

## Changes

1. \`promo.ts\`: validate a code and compute its discount
2. \`totals.ts\`: subtract the discount from the subtotal
3. \`CheckoutForm.tsx\`: add the promo code field
4. Tests for expired, unknown and valid codes
`;

const DIFF = `diff --git a/src/checkout/promo.ts b/src/checkout/promo.ts
new file mode 100644
index 0000000..8f2c1aa
--- /dev/null
+++ b/src/checkout/promo.ts
@@ -0,0 +1,13 @@
+export interface PromoCode {
+  code: string;
+  percentOff: number;
+  expiresAt: Date;
+}
+
+export function promoDiscount(promo: PromoCode | null, subtotal: number): number {
+  if (!promo) return 0;
+  if (promo.expiresAt < new Date()) {
+    throw new Error("expired");
+  }
+  return Math.round(subtotal * promo.percentOff) / 100;
+}
diff --git a/src/checkout/totals.ts b/src/checkout/totals.ts
index 41d0c2e..b7719fe 100644
--- a/src/checkout/totals.ts
+++ b/src/checkout/totals.ts
@@ -28,5 +28,6 @@ export function orderTotal(cart: Cart): number {
   const subtotal = cart.items.reduce((sum, item) => sum + item.salePrice, 0);
   const shipping = shippingFor(cart);
 
-  return subtotal + shipping;
+  const discount = promoDiscount(cart.promo, subtotal);
+  return subtotal - discount + shipping;
 }
`;

const LINEAR_STATE = { name: "Todo", color: "#e2e2e2", type: "unstarted" };
const linear = (identifier: string, title: string, description: string, branchName: string) => ({
  id: identifier,
  identifier,
  title,
  description,
  priority: 2,
  priorityLabel: "High",
  url: `https://linear.app/acme/issue/${identifier}`,
  branchName,
  dueDate: null,
  updatedAt: "2026-01-15T09:00:00Z",
  state: LINEAR_STATE,
  team: { name: "Engineering", key: "ENG" },
  labels: [{ name: "Feature", color: "#58a6ff" }],
  project: null,
});

export const checks = (done: number): Partial<PrEntry> => {
  const names = ["lint", "typecheck", "unit tests", "e2e tests"];
  return {
    ciStatus: done === names.length ? "success" : "pending",
    ciChecks: names.map((name, i) => ({
      name,
      status: i < done ? "success" : "pending",
      url: `https://github.com/acme/shop/actions/runs/${i}`,
      jobId: i + 1,
    })),
  };
};

/** The new worktree, once created. */
export const taskWorktree = (over: Partial<ProjectWorktreeSnapshot> = {}): ProjectWorktreeSnapshot =>
  worktree(TASK_ID, TASK, {
    status: "running",
    ...over,
  });

const codexBody: Line[] = [
  user("The cart total is sometimes off by a cent. Find out why and fix it."),
  [],
  say("Prices are floats, so rounding each line adds up to a different total."),
  [],
  [
    [S.green, "• "],
    [S.bold, "Edited"],
    [S.plain, " src/cart/money.ts "],
    [S.green, "(+18"],
    [S.red, " -7)"],
  ],
  more("Sum in cents, round once at the end"),
  [],
  [
    [S.green, "• "],
    [S.bold, "Ran"],
    [S.plain, " bun test cart"],
  ],
  sub("42 pass, 0 fail"),
  [],
];
export const codexPr: Line[] = [
  [
    [S.green, "• "],
    [S.bold, "Ran"],
    [S.plain, " gh pr create --fill"],
  ],
  sub("https://github.com/acme/shop/pull/128"),
  [],
];
export const codexWatching: Line[] = [
  say("Fixed: totals are now computed in cents. PR #128 is open, waiting for CI."),
  [],
];

export const screen = (body: Line[] = [], spinner: string | null = null): Screen => ({
  agent: { body: [...body], spinner, input: "", hint: HINT },
  pane: null,
});

export function demo(): DemoServer {
  const server = new DemoServer();
  server.worktrees = [
    worktree("rounding", ROUNDING, { agentName: "codex", status: "running" }),
    worktree("search", "search-filters", { prs: [pr(125, "search-filters")] }),
    worktree("dark", "dark-mode", { mux: false, status: "closed", prs: [pr(119, "dark-mode", { state: "merged" })] }),
  ];
  server.apiWorktrees = [worktree("limits", "rate-limits", { agentName: "opencode", status: "running" })];
  const codex = screen(codexBody, WORKING);
  if (codex.agent) codex.agent.hint = [[S.dim, "  ? for shortcuts"]];
  server.screens.set("rounding", codex);
  server.linearIssues = [
    linear(
      "ENG-147",
      "Remember the last used address",
      "Prefill the shipping form for signed-in customers.",
      "eng-147-last-address",
    ),
    linear(
      "ENG-151",
      "Show stock levels on product pages",
      "Warn customers when only a few items are left.",
      "eng-151-stock-levels",
    ),
  ];
  server.jiraIssues = [
    {
      key: "SHOP-87",
      url: "https://acme.atlassian.net/browse/SHOP-87",
      status: { name: "To Do", category: "new" },
      title: "Export orders as CSV",
      projectKey: "SHOP",
      priority: "Medium",
      description: null,
      branchName: "shop-87-export-orders",
    },
  ];
  server.artifactContent = PLAN;
  server.artifacts = [PLAN_ARTIFACT];
  server.diff = {
    branchDiff: { base: "origin/main", diff: DIFF, truncated: false },
    uncommitted: "",
    uncommittedTruncated: false,
    gitStatus: "",
    unpushedCommits: [],
  };
  return server;
}

export const WORKING = "Working…";
export const PLAN_ARTIFACT = {
  id: "plan",
  path: `/home/dev/worktrees/${TASK}/plan.md`,
  title: "Promo codes plan",
  kind: "markdown" as const,
  createdAt: "2026-01-15T10:00:00Z",
  updatedAt: "2026-01-15T10:00:00Z",
  url: "",
  exists: true,
  mtimeMs: 1,
  size: 600,
};

export const PLAN_COMMENT = "One code per order, please.";

const TURN = "turn-3";
const call = (
  seq: number,
  title: string,
  kind: "edit" | "execute" | "read",
  status: "completed" | "in_progress",
): AgentChatItem => ({
  id: `tool:${seq}`,
  seq,
  turnId: TURN,
  type: "tool_call",
  toolCallId: `t${seq}`,
  name: kind === "execute" ? "Bash" : "Edit",
  title,
  kind,
  status,
  content: [],
  locations: [],
  rawInput: null,
  rawOutput: null,
  subagent: null,
});

export const chatItems: AgentChatItem[] = [
  {
    id: "a0",
    seq: 0,
    turnId: "turn-2",
    type: "agent_message",
    text: "The shop is running with promo codes. Try `SAVE10` at the checkout.",
  },
  { id: "u1", seq: 1, turnId: TURN, type: "user_message", attachments: [], text: CHAT_MESSAGE },
  { id: "a2", seq: 2, turnId: TURN, type: "agent_message", text: "I'll add a discount line to the order email." },
  call(3, "Edit src/email/order.tsx", "edit", "completed"),
  call(4, "bun test email", "execute", "completed"),
];
export const permission = (status: "pending" | "selected"): Extract<AgentChatItem, { type: "permission_request" }> => ({
  id: "perm",
  seq: 5,
  turnId: TURN,
  type: "permission_request",
  toolCallId: "t6",
  title: "git push -u origin add-promo-codes",
  toolKind: "execute",
  content: [],
  rawInput: null,
  plan: null,
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
  status,
  selectedOptionId: status === "selected" ? "allow" : null,
});
export const chatPush = call(6, "git push -u origin add-promo-codes", "execute", "completed");
export const chatDone: AgentChatItem = {
  id: "a7",
  seq: 7,
  turnId: TURN,
  type: "agent_message",
  text: "Done. The order email shows the discount, and the branch is pushed.",
};

export const chatSession = (over: Partial<AgentChatSession> = {}): AgentChatSession => ({
  agent: "claude",
  sessionId: "s1",
  adapter: "ready",
  error: null,
  running: true,
  activeTurnId: TURN,
  activeTurnStartedAt: "2026-01-15T10:00:52Z",
  lastStopReason: "end_turn",
  waiting: false,
  canSteer: true,
  queued: [],
  queuePaused: false,
  configOptions: [],
  commands: [],
  usage: null,
  ...over,
});
