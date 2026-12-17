import { expect, it } from "vitest";
import { COMPOSER_STATUS, RpcPreviewFooter } from "../src/rpc-preview-footer.ts";

it("keeps configured footer sides and order, including empty selections, and expands actual statuses", () => {
  const footer = new RpcPreviewFooter();
  const context = { id: "context", text: "37.5%/32k" };
  const branch = { id: "branch", text: "preview/footer" };
  footer.configure(JSON.stringify({ footer: ["status:z", context, "statuses"], footerRight: [branch, "status:missing"] }));
  footer.status("z", "\u001b[33mReady\u001b[39m");
  footer.status("a", "Online");
  footer.status(COMPOSER_STATUS, "internal attachment state");

  const before = footer.snapshot();
  expect(before.footer.map(item => item.id)).toEqual(["status:z", "context", "status:a", "status:z"]);
  expect(before.footer[0]?.rawStatus).toBe("\u001b[33mReady\u001b[39m");
  expect(before.footerRight).toEqual([branch]);

  footer.status("z", undefined);
  expect(footer.snapshot().footer.map(item => item.id)).toEqual(["context", "status:a"]);
  footer.configure(JSON.stringify({ footer: [], footerRight: [] }));
  expect(footer.snapshot().footer).toEqual([]);
  expect(footer.snapshot().footerRight).toEqual([]);
});

it("uses full-turn effective speed and first real content for TTFT, only when tps is selected and not owned by an extension", () => {
  const footer = new RpcPreviewFooter();
  footer.beginTurn(1000);
  footer.content("start", 1200);
  footer.content("thinking_start", 1600);
  footer.content("text_start", 1800);
  footer.reply(24, 2200);

  footer.configure(JSON.stringify({ footer: ["statuses"], footerRight: [] }));
  expect(footer.snapshot().footer).toEqual([]);
  footer.configure(JSON.stringify({ footer: [], footerRight: ["status:tps"] }));
  expect(footer.snapshot().footerRight[0]?.text).toBe("eff 20 t/s | 0.6s ttft");

  footer.status("tps", "\u001b[33mExtension rate\u001b[39m");
  expect(footer.snapshot().footerRight[0]?.rawStatus).toBe("\u001b[33mExtension rate\u001b[39m");
  footer.status("tps", undefined);
  expect(footer.snapshot().footerRight).toEqual([]);
});
