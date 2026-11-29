/**
 * One coherent, explicitly simulated workday for the reading-first demo.
 * No account, email, page or agent run is represented as live evidence here.
 * The parent UI supplies the existing real service marks from shared/icons.
 */
import type { AppId, Deck, Point, ThreadAttention } from "./contract";

export const WORKDAY_DISCLOSURE = "Sample workspace - simulated drafts and replies";

export const WORKDAY_CONTEXT = {
  persona: "Mika, an independent developer preparing the Aster client pilot",
  client: "Priya",
  product: "Aster",
  handoverDate: "2026-12-04",
  handoverDay: "Friday",
  handoverTime: "12:00",
  earlierEngineeringTime: "17:00",
  followUpDate: "2026-12-07",
  followUpDay: "Monday",
  /** These instructions are human context, not an automatic error detector. */
  readingTask: "Read the latest context and the complete proposed output before deciding what to change.",
} as const;

interface WorkdaySource {
  sourceMessageId: string;
  text: string;
  kind: "plan" | "reply" | "question";
  app: AppId;
  question?: {
    requestId: string;
    questions: { id: string; question: string; options: string[] }[];
  };
}

/** Structurally compatible with the offline mock fixture and server source shapes. */
export interface WorkdayFixture {
  thread: {
    threadId: string;
    title: string;
    project: string;
    attention: ThreadAttention;
    updatedAt: string;
    app: AppId;
  };
  source: WorkdaySource;
  deck: Deck;
  service: { name: string; family: string; icon: "gmail" | "notion" | "t3" };
  sample: true;
  disclosure: typeof WORKDAY_DISCLOSURE;
}

export interface WorkdayResult {
  sample: true;
  kind: "draft-edit" | "paragraph-comment" | "agent-answer";
  pointId: string;
  before: string;
  /** A rewritten draft sentence or simulated agent continuation, never a live delivery claim. */
  after?: string;
  response: string;
  disclosure: typeof WORKDAY_DISCLOSURE;
}

const CREATED_AT = "2026-11-29T09:50:00.000Z";

const handoverParagraphs = [
  "Latest client note, received after drafting: Priya asked for a handover at 12:00 on Friday, 4 December, before her team leaves for the afternoon.",
  "This reply was drafted from the earlier engineering checklist, which used a 17:00 delivery target and included the optional import walkthrough.",
  "Hi Priya,\nI can hand over the Aster pilot on Friday at 17:00, including a short import walkthrough.",
  "The pilot account and sample records will be ready. I will send the access link and a one-page quick-start guide before we meet.",
  "We can use the call to check the review workflow together and collect your team's questions, rather than asking everyone to learn the setup alone.",
  "Please confirm that this time works for your team, and tell me who should receive the pilot invitation.\nBest,\nMika",
];

const notionParagraphs = [
  "Aster pilot launch checklist. The aim is to give Priya's team a useful first session on Friday, 4 December, without treating the pilot as a finished public release.",
  "Priya's team will evaluate the pilot after the handover and send feedback on Monday, 7 December. Their acceptance is not recorded yet, so Mika still needs to decide the public launch timing.",
  "Prepare the pilot account, import the agreed sample records, and send the access link with a short getting-started guide before the Friday 12:00 handover.",
  "After Friday's handover, publish the launch note and open the sign-up page.",
  "Keep the pilot feedback in one place, including any confusing labels, missing permissions, and the three tasks the client most wants to finish without help.",
  "Review that feedback with Priya on Monday, decide what is needed for the next invitation group, and keep any remaining product limitations visible in the launch note.",
];

const rolloutQuestion = "When should I enable public sign-up: after Priya accepts the pilot, for pilot invitations only, or for everyone after the handover?";
const rolloutOptions = ["After client acceptance", "Pilot invites only", "Open public sign-up"];
const retryParagraphs = [
  "Aster implementation proposal for the client pilot. The account and import flow can be prepared for Friday's 12:00 handover while the broader release decision stays separate.",
  "I recommend keeping automatic import retries off until the server supports a request key that prevents the same import being applied twice after a connection drops.",
  "For this pilot, show a clear retry button and retain the pending file, so the user can recover without choosing the file again. This keeps the first version small without hiding an uncertain result.",
  "Keep public sign-up behind a feature flag. The pilot invitation route can remain available while Priya's team checks the workflow and sends its feedback on Monday.",
  rolloutQuestion,
  "My recommendation is to wait for client acceptance, then enable the wider route. Once you choose, I will update the plan and release checklist; this proposal has not deployed anything.",
];

function fixture(input: {
  id: string;
  title: string;
  app: AppId;
  service: WorkdayFixture["service"];
  kind: WorkdaySource["kind"];
  attention: ThreadAttention;
  headline: string;
  paragraphs: string[];
  points: Point[];
  question?: WorkdaySource["question"];
}): WorkdayFixture {
  const sourceMessageId = `sample-workday-${input.id}-1`;
  return {
    thread: {
      threadId: input.id,
      title: input.title,
      project: "Aster pilot",
      attention: input.attention,
      updatedAt: CREATED_AT,
      app: input.app,
    },
    source: {
      sourceMessageId,
      text: input.paragraphs.join("\n\n"),
      kind: input.kind,
      app: input.app,
      ...(input.question ? { question: input.question } : {}),
    },
    deck: {
      threadId: input.id,
      sourceMessageId,
      title: input.title,
      attention: input.attention,
      headline: input.headline,
      points: input.points,
      createdAt: CREATED_AT,
      splitter: "sample-workday",
    },
    service: input.service,
    sample: true,
    disclosure: WORKDAY_DISCLOSURE,
  };
}

const handoverSentence = "I can hand over the Aster pilot on Friday at 17:00, including a short import walkthrough.";

const handover = fixture({
  id: "handover-reply",
  title: "Priya: pilot handover",
  app: "gmail",
  service: { name: "Gmail", family: "Google Workspace", icon: "gmail" },
  kind: "reply",
  attention: "report",
  headline: "Read Priya's handover reply",
  paragraphs: handoverParagraphs,
  points: [
    { id: "p1", index: 1, kind: "claim", glance: "Latest note: Friday 12:00", quote: handoverParagraphs[0]! },
    { id: "p2", index: 2, kind: "claim", glance: "Draft used the earlier 17:00 target", quote: handoverParagraphs[1]! },
    { id: "p3", index: 3, kind: "draft", glance: "Offer Friday 17:00 with import demo", quote: handoverSentence },
    { id: "p4", index: 4, kind: "draft", glance: "Send pilot access and quick-start guide", quote: handoverParagraphs[3]! },
    { id: "p5", index: 5, kind: "draft", glance: "Check the workflow together on the call", quote: handoverParagraphs[4]! },
    { id: "p6", index: 6, kind: "draft", glance: "Ask Priya to confirm the slot", quote: "Please confirm that this time works for your team, and tell me who should receive the pilot invitation." },
  ],
});

const notion = fixture({
  id: "pilot-launch",
  title: "Aster: pilot checklist",
  app: "notion",
  service: { name: "Notion", family: "Launch workspace", icon: "notion" },
  kind: "plan",
  attention: "plan",
  headline: "Read the pilot launch checklist",
  paragraphs: notionParagraphs,
  points: [
    { id: "p1", index: 1, kind: "claim", glance: "Pilot first, not a finished public release", quote: notionParagraphs[0]!, anchor: "sample-notion-pilot-p1" },
    { id: "p2", index: 2, kind: "claim", glance: "Client feedback is due on Monday", quote: notionParagraphs[1]!, anchor: "sample-notion-pilot-p2" },
    { id: "p3", index: 3, kind: "step", glance: "Prepare access before Friday noon", quote: notionParagraphs[2]!, anchor: "sample-notion-pilot-p3" },
    { id: "p4", index: 4, kind: "step", glance: "Open sign-up after Friday's handover", quote: notionParagraphs[3]!, anchor: "sample-notion-pilot-p4" },
    { id: "p5", index: 5, kind: "step", glance: "Collect pilot feedback in one place", quote: notionParagraphs[4]!, anchor: "sample-notion-pilot-p5" },
    { id: "p6", index: 6, kind: "step", glance: "Review the next invitation group on Monday", quote: notionParagraphs[5]!, anchor: "sample-notion-pilot-p6" },
  ],
});

const retry = fixture({
  id: "retry-policy",
  title: "Aster: rollout decision",
  app: "t3",
  service: { name: "T3 Code", family: "Coding agent", icon: "t3" },
  kind: "question",
  attention: "question",
  headline: "Read the proposal, choose the rollout",
  paragraphs: retryParagraphs,
  points: [
    { id: "p1", index: 1, kind: "claim", glance: "Pilot readiness and public launch differ", quote: retryParagraphs[0]! },
    { id: "p2", index: 2, kind: "step", glance: "Prevent duplicate imports before retries", quote: retryParagraphs[1]! },
    { id: "p3", index: 3, kind: "step", glance: "Keep the file and offer a manual retry", quote: retryParagraphs[2]! },
    { id: "p4", index: 4, kind: "step", glance: "Keep pilot invitations available", quote: retryParagraphs[3]! },
    { id: "p5", index: 5, kind: "question", glance: "When should public sign-up open?", quote: rolloutQuestion, questionId: "rollout-timing", options: [...rolloutOptions] },
    { id: "p6", index: 6, kind: "claim", glance: "Recommendation: wait for client acceptance", quote: retryParagraphs[5]! },
  ],
  question: { requestId: "sample-request-rollout-gate", questions: [{ id: "rollout-timing", question: rolloutQuestion, options: [...rolloutOptions] }] },
});

/** Order is the intended reading story; the app may sort its inbox separately. */
export const WORKDAY_FIXTURES: WorkdayFixture[] = [handover, notion, retry];

export const WORKDAY_NOTES: Array<{ threadId: string; pointId: string; text: string }> = [
  { threadId: "handover-reply", pointId: "p3", text: "Say I can hand over the Aster pilot on Friday at 12:00, with the import walkthrough on Monday." },
  { threadId: "pilot-launch", pointId: "p4", text: "Keep sign-up pilot-only until Priya accepts it. We can publish the launch note on Monday." },
];

export const WORKDAY_QUESTIONS: Record<string, string> = {
  "handover-reply": "What time does Priya want the handover?",
  "pilot-launch": "When will Priya's team send feedback?",
  "retry-policy": "Why keep automatic retries off?",
};

/** Continuations for an explicitly labelled sample run, not real integration receipts. */
export const WORKDAY_RESULTS: Record<string, WorkdayResult> = {
  "handover-reply": {
    sample: true,
    kind: "draft-edit",
    pointId: "p3",
    before: handoverSentence,
    after: "I can hand over the Aster pilot on Friday at 12:00, with the import walkthrough on Monday.",
    response: "Sample draft revised: Friday 12:00 handover, import walkthrough on Monday. Nothing has been emailed.",
    disclosure: WORKDAY_DISCLOSURE,
  },
  "pilot-launch": {
    sample: true,
    kind: "paragraph-comment",
    pointId: "p4",
    before: notionParagraphs[3]!,
    response: "Sample comment attached to this paragraph: keep sign-up pilot-only until Priya accepts it; publish the launch note on Monday. The page text has not been rewritten.",
    disclosure: WORKDAY_DISCLOSURE,
  },
  "retry-policy": {
    sample: true,
    kind: "agent-answer",
    pointId: "p5",
    before: rolloutQuestion,
    after: "Keep pilot invitations available. Enable public sign-up only after Priya accepts the pilot, and keep automatic import retries off until duplicate-request protection is ready.",
    response: "Sample agent continuation: rollout choice recorded as After client acceptance. The implementation plan is updated in the sample; nothing has been deployed.",
    disclosure: WORKDAY_DISCLOSURE,
  },
};
