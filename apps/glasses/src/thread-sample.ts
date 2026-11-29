/** Public, offline examples for the device/simulator: no real files, projects, runs or users. */
export const SAMPLE_THREAD_ID = "sample-import-review";
export const SAMPLE_WORKING_ID = "sample-import-tests";
export const SAMPLE_THREAD_TITLE = "Import retry plan";
export const SAMPLE_WORKING_TITLE = "Importer tests";
export const SAMPLE_THREAD_PROGRESS = ["Sample: importer tests running", "Loaded the saved checkpoint", "Checking that retries write once"];
export const SAMPLE_THREAD_STEERED = ["Sample: captured your steer", "Replaying the interrupted batch", "Checking for duplicate rows"];
export const SAMPLE_THREAD_STEER = "Run the retry test again with the same batch ID.";
export const SAMPLE_THREAD_NOTE = "Keep the old checkpoint until tests pass.";

export const SAMPLE_AGENT_OUTPUT = `# Import retry plan
I recommend keeping retries safe for the pilot. An interrupted import should pick up where it stopped, not start over.

## What I would change
- Record the **batch ID** before writing records.
  - Keep the checkpoint in \`packages/importer/src/backfill/retry-queue/checkpoints/store.ts\`.
- Keep the old checkpoint until the retry succeeds. Leave the export path alone.
- Show a link to the [operator guide](https://example.com/help/pilot/operations/recovery/import-retries).

## Validation
| Check | Expected result |
| --- | --- |
| Same input twice | One batch, no duplicates |
| Interrupted write | Resume from the saved checkpoint |

## Proposed implementation
\`\`\`ts
async function runBatch(batch: Batch) {
  const previous = await checkpoints.load(batch.id);
  if (previous?.completed) return previous.summary;
  const resume = previous?.lastRecord ?? 0;
  for (const record of batch.records.slice(resume)) {
    await writeOnce(batch.id, record);
    await checkpoints.advance(batch.id, record.id);
  }
  return checkpoints.complete(batch.id);
}
\`\`\`

## Rollout
I would run the importer tests first and leave public sign-up unchanged. Go ahead only when the pilot is ready.`;

export const SAMPLE_AGENT_REPLY = `# Import retry check
The sample batch was replayed twice. It finished with one batch and no duplicate rows.

## What changed
I kept the existing checkpoint while the retry was running. The export path and public sign-up stayed untouched.

This is a simulator example; no real files or services were changed.`;
