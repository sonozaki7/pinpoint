import { CLOUD_URL, type AppId, type Deck, type SendResult } from "../../../../shared/contract";
import { newDeviceId } from "../../../glasses/src/device";
import { HttpPinpointApi } from "../../../glasses/src/api";
import { MockPinpointApi } from "../../../glasses/src/mock";
import type { SamplePersona } from "../../../glasses/src/model";
import { SAMPLE_THREAD_ID, SAMPLE_WORKING_ID } from "../../../glasses/src/thread-sample";

type VoicePurpose = "note" | "ask" | "task" | "reply" | "steer";
const EXAMPLE_RECIPIENT = "sample@example.com";
const order = (ids: string[], id: string) => ids.includes(id) ? ids.indexOf(id) : ids.length;

/**
 * The website has no connection to a real workspace. Inherit the simulator's
 * in-memory inbox, drafts, edits, run IDs, progress and result. Only the
 * explicitly opted-in microphone uses the existing transcription endpoint.
 */
export class WebApi extends MockPinpointApi {
  private readonly voiceDevice = newDeviceId();
  private readonly personaForWeb: SamplePersona;

  constructor(persona: SamplePersona = "developer") {
    super({ extended: true, sample: true, persona, threadFlow: true });
    this.personaForWeb = persona;
  }

  override async inbox(): ReturnType<MockPinpointApi["inbox"]> {
    const inbox = await super.inbox();
    const first = this.personaForWeb === "developer"
      ? [SAMPLE_THREAD_ID, SAMPLE_WORKING_ID, "launch-post", "draft-priya"]
      : ["landlord-reply", "saturday-plan", "school-newsletter"];
    const items = inbox.items.map(item => item.threadId === "launch-post"
      ? { ...item, title: "Pilot launch post", summary: "Sample · launch review", pointCount: 2 }
      : item);
    return { ...inbox, items: items.sort((a, b) => order(first, a.threadId) - order(first, b.threadId)) };
  }

  override async deck(threadId: string): Promise<Deck> {
    const deck = await super.deck(threadId);
    if (threadId === "launch-post") {
      // Keep the fixture's actual review target but remove obsolete product
      // copy from this short web story. Give the excerpt its own version.
      const points = deck.points.filter(point => ["p3", "p4"].includes(point.id));
      return { ...deck, title: "Pilot launch post", sourceVersion: "sample:pilot-launch-excerpt-v1",
        points, sourceText: points.map(point => point.quote).join("\n\n") };
    }
    const { items } = await super.inbox();
    if (items.some(item => item.threadId === threadId && item.app === "gmail")) {
      return { ...deck, recipient: EXAMPLE_RECIPIENT };
    }
    return deck;
  }

  override async send(threadId: string): Promise<SendResult> {
    const { items } = await super.inbox();
    const app: AppId = items.find(item => item.threadId === threadId)?.app ?? "t3";
    const result = await super.send(threadId);
    if (!result.ok || (app !== "gmail" && app !== "notion")) return result;
    return { ...result, delivered: "sample", receipt: { lines: [{ app, ok: true, text:
      app === "gmail" ? "Sample draft. No email sent." : "Sample review. No page changed." }] } };
  }

  override async voice(pcm?: Uint8Array): Promise<{ text: string; verdict?: "object" | "note" }> {
    if (!pcm || pcm.length < 6_400) throw new Error("No speech captured");
    const result = await new HttpPinpointApi(CLOUD_URL, { device: async () => this.voiceDevice, token: async () => null }).voice(pcm);
    if (!result.text.trim()) throw new Error("Nothing was heard");
    return result;
  }

  async suggest(context: { threadId: string; pointId?: string } | undefined, purpose: VoicePurpose): Promise<string> {
    return (await super.voice(undefined, context, purpose)).text;
  }
}
