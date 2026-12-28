// The seven places where a run can stop, and what each answer really does there. The same word means different things to the engine:
// "reject" after a review pass throws that pass away, but at the end it asks for more. And more passes after the last one need `extend`.
// Read from src/agents/orchestrator/index.js, src/commands/generate-abc.js and src/commands/generate-sc3.js.
// words: this stop can take text. go / ok / more / quit: [button, resolution, what happens now, a warning to show first]
const minus = 'The final score will be the version before this one. This one stays in its own file.';
export const STOPS = {
  done: {
    title: () => 'The composer says this version is finished', words: true,
    go: (n) => [`Do another pass with ${n}`, { action: 'direct' }, 'Sent. The composer is working on your changes.'],
    ok: ['Accept this version', { action: 'approve' }, 'Accepted. The run goes on to the next step.'],
    more: ['Do another pass, it chooses what', { action: 'reject' }, 'Sent. The composer picks what to improve.'],
  },
  agent_output: {
    title: (p) => `Pass ${(p.iteration ?? 0) + 1} is written`, words: true,
    go: (n) => [`Keep this pass and work on ${n}`, { action: 'direct' }, 'Kept. The composer works on your changes next.'],
    ok: ['Keep this pass and go on', { action: 'approve' }, 'Kept. The composer decides what comes next.'],
    more: ['Throw this pass away', { action: 'reject' }, 'Thrown away. The composer tries again from the version before it.', 'The composer goes back to the version before this pass and tries again. The next pass is written over this one\'s file.'],
    quit: ['Stop here', { action: 'quit' }, `Stopped. ${minus}`, minus],
  },
  max_iterations: {
    title: (p) => p.iterations === 1 ? 'The one review pass is used' : `All ${p.iterations} review passes are used`, words: true,
    go: (n) => [`Add one pass with ${n}`, { action: 'direct', extend: 1 }, 'Sent. The composer is working on your changes.'],
    ok: ['Accept this version', { action: 'approve' }, 'Accepted. The run goes on to the next step.'],
    more: ['Add one pass, it chooses what', { action: 'approve', extend: 1 }, 'Sent. The composer picks what to improve.'],
  },
  decision: {
    title: (p) => p.decision?.action === 'done' ? 'The composer wants to stop here' : 'This is what the composer wants to do next', words: true,
    go: (n) => [`Do ${n} from me first`, { action: 'direct' }, 'Sent. The composer decides again with your words.'],
    ok: ['Yes, go on', { action: 'approve' }, 'Going on.'],
    quit: ['Stop here', { action: 'quit' }, 'Stopped. The version you hear now is the final score.', 'The version you hear now becomes the final score, and the run goes on to the next step.'],
  },
  blueprint: {
    title: (p) => `The plan is ready${p.segmentPlan?.title ? `: ${p.segmentPlan.title}` : ''}`,
    ok: ['Write it from this plan', { action: 'approve' }, 'The composer is writing the notes.'],
    quit: ['Stop here', { action: 'quit' }, 'Stopped. Nothing was written for this movement or the ones after it.', 'Nothing is written for this movement or the ones after it.'],
  },
  segment: {
    title: (p) => `Part ${p.segIndex} of ${p.totalSegments} is written${p.segName ? `: ${p.segName}` : ''}`,
    ok: ['Go on with the next part', { action: 'approve' }, 'The composer is writing the next part.'],
    quit: ['Stop here', { action: 'quit' }, 'Stopped. The parts written so far are kept.', 'The run ends. The parts written so far are kept, and --resume can go on from them.'],
  },
  sc3_mix: {
    title: (p) => `The sound design is ready${p.stem ? `: ${p.stem}` : ''}`,
    ok: ['Build the sound patch', { action: 'approve' }, 'The patch is being built.'],
  },
};
// The path of the score a stop is about, if it has one
export const versionOf = (gate) => gate?.payload?.versionPath || null;
