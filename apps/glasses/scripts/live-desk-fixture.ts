// The real desk routes and review service, with no credentials or provider calls.
import { serve } from "../../server/node_modules/@hono/node-server/dist/index.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEnv } from "../../server/src/core/env";
import { FakeT3Client, FakeTelegramNotifier } from "../../server/src/core/fakes";
import { BUILTIN_FIXTURES } from "../../server/src/core/builtinFixtures";
import { DeckStore } from "../../server/src/core/decks";
import { ReviewStore } from "../../server/src/core/reviews";
import { PinpointService } from "../../server/src/core/service";
import { createNaiveSplitter } from "../../server/src/core/splitter/index";
import { createApp } from "../../server/src/http/app";
import { T3ReviewSource } from "../../server/src/sources/t3";
import { NotionReviewSource } from "../../server/src/sources/notion";
import { GmailDraftSource } from "../../server/src/sources/gmail";

const dir = await mkdtemp(join(tmpdir(), "pinpoint-desk-review-"));
const env = readEnv({ PINPOINT_MODE: "live", PINPOINT_DATA_DIR: dir, SPLITTER_PROVIDER: "fixture" });
const updatedAt = new Date().toISOString();
const plans = ["sentence", "point", "matched", "uncertain"].map(name => ({
  thread: { threadId: "test-" + name, title: "Desk " + name, project: "Test", updatedAt, attention: "report" as const },
  source: { sourceMessageId: "output-" + name, kind: "reply" as const,
    text: "# Recommendation\n\nKeep the checkpoint for now. Run the small test after each update. Check that notes still point at the original sentence.\n\n## Verification\n\nKeep the test local. Confirm the output cannot move a saved note to new text. The summary should say exactly what happened." },
}));
const question = structuredClone(BUILTIN_FIXTURES[0]!);
question.thread.updatedAt = updatedAt;
const fixtures = [...plans, question];
const matched = plans.find(item => item.thread.threadId === "test-matched")!;
const matchedDeck = { threadId: matched.thread.threadId, sourceMessageId: matched.source.sourceMessageId,
  title: matched.thread.title, attention: "report" as const, headline: "Review a sentence", createdAt: updatedAt, splitter: "fixture",
  points: [{ id: "p1", index: 1, kind: "draft" as const, quote: "Keep the checkpoint for now.", glance: "Keep checkpoint" }] };
const t3Sink = new FakeT3Client(fixtures);
const baseProviderWrite = t3Sink.sendMessage.bind(t3Sink);
const t3 = Object.assign(t3Sink, {
  async sendMessage(...args: Parameters<FakeT3Client["sendMessage"]>) {
    await baseProviderWrite(...args);
    if (args[0] === "test-uncertain") throw new Error("Synthetic lost provider acknowledgement");
  },
  async assertAllowedThread(id: string) {
    if (!fixtures.some(item => item.thread.threadId === id)) throw new Error("Not a fixture thread");
  },
  async threadLive(id: string) {
    return { threadId: id, title: "Desk report", state: "working" as const, runId: "test-run",
      progress: ["Checking locally"], updatedAt };
  },
});
let notionWrites = 0;
let gmailWrites = 0;
let notionApprovals = 0;
const notionPage = { id: "test-notion", title: "Desk Notion", url: "", updatedAt,
  blocks: [{ id:"sample-block", text:"Keep the original heading. Add the review note to this block." }] };
const notionApproval = { ...notionPage, id: "test-notion-approval", title: "Desk approval" };
const notionEmpty = { ...notionPage, id: "test-notion-empty", title: "Desk empty Notion" };
const notion = new NotionReviewSource({ notion: {
  async listReviewPages() { return [notionPage, notionApproval, notionEmpty]; },
  async getReviewPage(id) { return [notionPage, notionApproval, notionEmpty].find(page => page.id === id) ?? null; },
  async commentOnBlock() { notionWrites++; },
  async commentOnPage() { notionWrites++; },
  async setReviewStatus(_id, status) { if (status === "Approved") notionApprovals++; },
}});
const mail = { id: "test-mail", messageId: "wire-mail", threadId: "wire-thread", subject: "Desk Gmail",
  body: "The handoff is set for five.", to: "", toName: "Fixture", link: "", updatedAt };
const gmail = new GmailDraftSource({ drafts: {
  async listDrafts() { return [mail]; },
  async getDraft() { return mail; },
  async getReviewedDraft() { return { draft: mail, version: "wire-hash", raw: "fixture", recipient: "you" }; },
  async sendReviewedDraft() { gmailWrites++; return { id: "sent", threadId: "wire-thread", link: "" }; },
  async updateDraft() { throw new Error("Unexpected legacy Gmail write"); },
  async sendDraft() { throw new Error("Unexpected legacy Gmail send"); },
}});
const service = new PinpointService({ env, t3, t3Live: true, telegram: new FakeTelegramNotifier(), splitter: createNaiveSplitter(),
  decks: new DeckStore(dir), reviews: new ReviewStore(dir),
  voice: { async transcribe() { return { text: "Say the handoff is set for noon.", via: "scripted" }; } },
  sources: [new T3ReviewSource(t3), notion, gmail],
  precomputed: new Map([[matched.thread.threadId, matchedDeck], ...(question.deck ? [[question.thread.threadId, question.deck] as const] : [])]),
});
await service.start();
await service.preload();
const app = createApp({ service });
app.get("/__proof", c => c.json({ t3: t3.sent.length, answers: t3.answered.length, notion: notionWrites, notionApprovals, gmail: gmailWrites }));
const server = serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch }, info => console.log("TEST_DESK_PORT=" + info.port));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await new Promise<void>(resolve => server.close(() => resolve()));
  await service.stop();
  await rm(dir, { recursive: true, force: true });
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
