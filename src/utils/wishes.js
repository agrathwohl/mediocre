/**
 * What the listener asks for while a run works. A wish waits here until the model call that it is about is made, and is then put at the
 * end of that call's message. So a part that is not written yet can still be changed, without a stop.
 *
 * to: 'part' (movement, part) | 'movement' (movement, before it is planned) | 'review' (the next decision about a movement) | 'sound' (the patch)
 */
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

const KIND = { part: 'part', movement: 'plan', review: 'decide', sound: 'sound' };
const ABOUT = {
  part: 'It is about this segment. Where it differs from the plan above, this wins. Keep the bar count, the voices and the output format as they are asked for.',
  movement: 'It is about this movement. Where it differs from the movement plan above, this wins.',
  review: 'It is a request about the score as it is now. Do it before anything else, and do not answer "done" before it is done.',
  sound: 'It is about how this piece should sound. Where it differs from your own idea, this wins.',
};
const same = (a, b) => (a ?? 1) === (b ?? 1);
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

export class Wishes extends EventEmitter {
  /** file: where they are kept, so that no words are lost */
  constructor(file = null) { super(); this.list = []; this.begun = new Set(); this.file = file; }

  keep() {
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(`${this.file}.new`, JSON.stringify(this.list, null, 2));
      fs.renameSync(`${this.file}.new`, this.file);
    }
    this.emit('change', this.list);
  }

  add({ to, movement = null, part = null, text }) {
    const words = typeof text === 'string' ? text.trim() : '';
    if (!KIND[to]) throw refuse(400, 'BAD_WISH', 'Say what the wish is about');
    if (!words || words.length > 4000) throw refuse(400, 'BAD_WISH', 'Write your wish, in 4000 letters at most');
    if (to === 'part' && !(Number.isInteger(part) && part > 0)) throw refuse(400, 'BAD_WISH', 'Say which part');
    if (this.begun.has(this.placeOf({ to, movement, part }))) throw refuse(409, 'TOO_LATE', to === 'part' ? 'This part is already being written' : 'This movement is already planned');
    const wish = { id: `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, to, movement, part, text: words, at: new Date().toISOString(), used: null };
    this.list.push(wish);
    this.keep();
    return wish;
  }

  drop(id) {
    const wish = this.list.find((w) => w.id === id);
    if (!wish) throw refuse(404, 'NO_WISH', 'This wish is not there any more');
    if (wish.used) throw refuse(409, 'TOO_LATE', 'The composer already has it');
    this.list = this.list.filter((w) => w !== wish);
    this.keep();
  }

  placeOf({ to, movement, part }) { return to === 'part' ? `part ${movement ?? 1}/${part}` : to === 'movement' ? `movement ${movement ?? 1}` : null; }

  waiting(to, movement) { return this.list.filter((w) => !w.used && w.to === to && same(w.movement, movement)); }

  /** The message of a model call with the wishes that are about it. The same call asked again (its tools, its corrections) gets them again */
  into(prompt, task) {
    const to = Object.keys(KIND).find((k) => KIND[k] === task.kind);
    if (!to) return prompt;
    const place = this.placeOf({ to, movement: task.movement, part: task.part });
    if (place) this.begun.add(place);
    const at = prompt.findLastIndex((m) => m.role === 'user');
    if (at < 0) return prompt;
    const mark = createHash('sha1').update(JSON.stringify(prompt[at].content)).digest('hex');
    const mine = this.list.filter((w) => w.to === to && (to === 'sound' || same(w.movement, task.movement)) && (to !== 'part' || w.part === task.part) && (!w.used || to === 'part' || to === 'sound' || w.mark === mark));
    if (!mine.length) return prompt;
    const fresh = mine.filter((w) => !w.used);
    fresh.forEach((w) => { w.used = new Date().toISOString(); w.mark = mark; });
    if (fresh.length) this.keep();
    const text = `\n\n## ⚠️ FROM THE LISTENER — ASKED WHILE YOU WERE WORKING\n${ABOUT[to]}\n${mine.map((w) => `- ${w.text}`).join('\n')}\n`;
    return prompt.map((m, i) => (i === at ? { ...m, content: [...m.content, { type: 'text', text }] } : m));
  }
}

/** The wishes of the run in this process */
export const wishes = new Wishes(path.join(process.cwd(), 'studio_wishes', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
