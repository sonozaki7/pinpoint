/** Only known short messages reach the glasses; provider errors can include private data. */
export const SEND_TEXT = {
  updateClient: "Update Pinpoint on your glasses",
  update: "Update Pinpoint on your computer",
  output: "Output changed. Review it again.",
  draft: "Draft changed. Review it again.",
  gmail: "Open this draft in Gmail.",
  editAgain: "Review this edit again.",
  gmailUncertain: "Send unconfirmed. Check Gmail.",
  gmailAlready: "Draft already sent.",
  acceptedNoMode: "Sent. Check the thread.",
  used: "Already approved. Nothing sent.",
  busy: "Agent is busy. Nothing sent.",
  steer: "Can't steer here. Nothing sent.",
  prompt: "Answer in T3 first. Nothing sent.",
} as const;

export function knownSendError(input: { code?: string; error?: string; status?: number }, app?: string): string | undefined {
  const error = input.error ?? "";
  const code = input.code ?? "";
  if (code === "client_update_required") return SEND_TEXT.updateClient;
  if (code === "desk_update_required") return SEND_TEXT.update;
  if (isUncertainWriteCode(code) || (!code || code === "failed") && /delivery unknown|do not resend|don.t resend|could not confirm delivery/i.test(error)) {
    return unconfirmedNotice(app);
  }
  if (app === "gmail") {
    if (code === "edit_required" || (!code && error === SEND_TEXT.editAgain)) return SEND_TEXT.editAgain;
    if (code === "gmail_send_unconfirmed" || code === "unconfirmed") return SEND_TEXT.gmailUncertain;
    if (code === "changed" || code === "draft_changed") return SEND_TEXT.draft;
    if (["gmail_format", "gmail_version_required", "gmail_send_guard", "edit_required", "open_in_gmail"].includes(code)) return SEND_TEXT.gmail;
    if (code === "gmail_already_sent") return SEND_TEXT.gmailAlready;
    if (code === "desk_update_required" || code === "update_required") return SEND_TEXT.update;
    // Older desks only return the short text inside SendResult/EditResult.
    if (!code) {
      if (error === SEND_TEXT.gmailUncertain) return SEND_TEXT.gmailUncertain;
      if (error === SEND_TEXT.draft) return SEND_TEXT.draft;
      if (error === SEND_TEXT.gmail || error === "Cannot safely send. Open Gmail.") return SEND_TEXT.gmail;
      if (error === SEND_TEXT.gmailAlready) return SEND_TEXT.gmailAlready;
      if (error === SEND_TEXT.update) return SEND_TEXT.update;
    }
    return undefined;
  }
  if (code === "desk_update_required" || code === "update_required" || /update pinpoint on your computer/i.test(error)) return SEND_TEXT.update;
  if (/^(already_approved|approval_used|approval_already_used)$/.test(code) ||
      /already (?:approved|used)|approval.{0,18}(?:used|consumed)|already been approved/i.test(error)) return SEND_TEXT.used;
  if (/^(busy|agent_busy|thread_busy)$/.test(code) ||
      /\bbusy\b|another message is being sent|wait for (?:the )?(?:(?:running|active) (?:turn|run)|(?:turn|run) to finish)/i.test(error)) return SEND_TEXT.busy;
  if (code === "draft_changed") return SEND_TEXT.draft;
  if (code === "open_in_gmail") return SEND_TEXT.gmail;
  if (/answer (?:the )?prompt in t3/i.test(error)) return SEND_TEXT.prompt;
  return undefined;
}

/** Keep only the server's short, known plan-mode notices, verbatim. */
export function planModeNotice(input: { error?: string }): string | undefined {
  const error = input.error;
  return error && /^(?:Plan mode (?:may be off|not restored)\. Check T3\.|Mode change unconfirmed\. Check T3\.|No message sent\. Plan mode restored\.)$/.test(error) ? error : undefined;
}

export function staleReviewNotice(input: { code?: string; error?: string }, app?: string): string | undefined {
  const output = /^Output changed\. (?:Review it again|Open it again)\.$/.test(input.error ?? "");
  if (input.code !== "changed" && (input.code || !output)) return undefined;
  return app === "gmail" && !output ? SEND_TEXT.draft : SEND_TEXT.output;
}

export function isSourceChanged(input: { code?: string; error?: string }): boolean {
  return input.code === "changed" && !knownSendError(input) && !planModeNotice(input);
}

export function unconfirmedNotice(app?: string | null): string {
  return app === "t3" ? "Send unconfirmed. Check T3."
    : app === "notion" ? "Send unconfirmed. Check Notion."
    : app === "gmail" ? SEND_TEXT.gmailUncertain : "Send unconfirmed. Check the app.";
}

/** Only specific pre-dispatch rejections permit another send. Unknown 2xx/5xx
 * results, network errors, and generic 'failed' do not prove non-delivery. */
export function writeFailure(input: { code?: string; error?: string }, app?: string | null) {
  const known = knownSendError(input, app ?? undefined);
  const uncertain = unconfirmedNotice(app);
  if (known === uncertain || /^Mode change unconfirmed\./.test(input.error ?? "")) {
    return { uncertain: true, notice: uncertain };
  }
  const plan = planModeNotice(input);
  const taskRejection = !app && [
    "Nothing to hand off.", "No allowed project to start the task in.", "This desk can't start tasks.", "Say what you want done.",
  ].includes(input.error ?? "");
  const proved = taskRejection || [
    "changed", "run_finished", "not_allowed", "unsupported", "client_update_required",
    "desk_update_required", "bad_request", "rate_limited", "desk_offline",
    "gmail_format", "gmail_version_required", "gmail_send_guard", "edit_required",
  ].includes(input.code ?? "") ||
    (!input.code && [SEND_TEXT.draft, SEND_TEXT.gmail, SEND_TEXT.update, SEND_TEXT.updateClient, SEND_TEXT.editAgain].includes(known as never)) ||
    (!!plan && !/^Mode change unconfirmed/.test(plan));
  if (input.code === "gmail_already_sent" || known === SEND_TEXT.gmailAlready) return { uncertain: true, notice: SEND_TEXT.gmailAlready };
  return proved ? { uncertain: false, notice: plan ?? known ?? (taskRejection ? input.error! : "Nothing sent.") } : { uncertain: true, notice: uncertain };
}

export function isUncertainWriteCode(code?: string): boolean {
  return code === "send_unconfirmed" || code === "gmail_send_unconfirmed" || code === "unconfirmed";
}
