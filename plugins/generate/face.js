/** Builds face.json from a movement's published stage file. The model only names ids; shaders and shapes are copied as they are. */

export const MOTIONS = ['still', 'breathe', 'strike', 'sink', 'drift', 'sag'];

const brightness = (hex) => [1, 3, 5].reduce((sum, i) => sum + parseInt(hex.slice(i, i + 2), 16), 0);

/** The brightest colour the movement itself gives a shape. */
function shapeColor(timeline, template) {
  const actions = timeline.flatMap((e) => e.actions);
  const objects = new Set(actions.filter((a) => a.type === 'spawn' && a.template === template).map((a) => a.objectId));
  const colors = actions.filter((a) => a.type === 'visual' && objects.has(a.objectId) && /^#[0-9a-f]{6}$/i.test(a.color)).map((a) => a.color);
  return colors.sort((a, b) => brightness(b) - brightness(a))[0] ?? null;
}

/** Short ids for the model to choose from. */
export function movementParts(movement) {
  const events = movement.ghostty.timeline.map((event, i) => ({ id: `t${i + 1}`, ...event }));
  const shapes = Object.entries(movement.choreography.templates.objects).map(([template, o], i) => ({
    id: `a${i + 1}`, name: o.description.split('. ')[0], description: o.description, shape: o.shape,
    color: shapeColor(movement.choreography.timeline, template),
  }));
  return { events, shapes };
}

export function faceErrors({ scenes, art }, { events, shapes }) {
  const errors = [];
  const unknown = (ids, known) => ids.filter((id) => !known.some((k) => k.id === id));
  const badScenes = unknown(scenes.map((s) => s.event), events), badArt = unknown(art.map((a) => a.id), shapes);
  if (badScenes.length) errors.push(`unknown timeline ids: ${badScenes.join(', ')}`);
  if (badArt.length) errors.push(`unknown art ids: ${badArt.join(', ')}`);
  if (scenes.length < 2 || scenes.length > 5) errors.push('give 2 to 5 scenes');
  if (scenes[0]?.morph !== 0 || scenes.at(-1)?.morph !== 1 || scenes.some((s, i) => i > 0 && s.morph <= scenes[i - 1].morph)) errors.push('scene morphs must rise from 0 to 1');
  if (art.length < 3 || art.length > 8 || new Set(art.map((a) => a.id)).size !== art.length) errors.push('give 3 to 8 different art shapes');
  if (art.some((a) => !MOTIONS.includes(a.motion) || !(a.from >= 0 && a.from < a.to && a.to <= 1))) errors.push('every art shape needs a known motion and 0 <= from < to <= 1');
  return errors;
}

/** The shape's own colour if it is seen on at least half of its scenes' backgrounds, else the text colour that is seen on most. */
function visibleColor(own, { from, to }, scenes) {
  const shown = scenes.filter((s, i) => s.morph <= to && (scenes[i + 1]?.morph ?? 2) > from);
  const seen = (color) => shown.filter((s) => Math.abs(brightness(color) - brightness(s.background ?? '#000000')) >= 100).length;
  if (own && seen(own) * 2 >= shown.length) return own;
  return [...shown.map((s) => s.foreground).filter(Boolean), '#ffffff'].reduce((best, c) => (seen(c) > seen(best) ? c : best));
}

export function buildFace({ scenes, art }, movement, source) {
  const { events, shapes } = movementParts(movement);
  const chosen = scenes.map((s) => ({ morph: s.morph, ...events.find((e) => e.id === s.event) }));
  const ids = new Set(chosen.flatMap((e) => [e.backgroundShader, e.textShader]).filter(Boolean));
  return {
    work: movement.workTitle, movement: movement.title, source,
    scenes: chosen.map((e) => ({
      morph: e.morph, label: e.label, background: e.backgroundShader, text: e.textShader,
      bg: e.background ?? '#000000', fg: e.foreground ?? '#ffffff', cursor: e.cursor ?? e.foreground ?? '#ffffff',
      palette: Object.fromEntries(e.palette.map((p) => [p.index, p.color])),
    })),
    shaders: Object.fromEntries([...ids].map((id) => [id, movement.ghostty.shaders[id]])),
    art: art.map((a) => {
      const { name, shape, color } = shapes.find((s) => s.id === a.id);
      return { name, shape, color: visibleColor(color, a, chosen), motion: a.motion, morph: [a.from, a.to] };
    }),
  };
}

const PLAIN = `void mainImage(out vec4 fragColor, in vec2 fragCoord){
 vec2 uv=fragCoord/iResolution.xy;
 vec4 term=texture(iChannel0,uv);
 float m=clamp(length(term.rgb-iBackgroundColor)*2.0,0.0,1.0);
 fragColor=vec4(mix(iBackgroundColor*(1.3-0.6*uv.y),term.rgb,m),1.0);
}`;

/** For a SynthDef that comes without a score. */
export function plainFace() {
  const scene = (morph, bg) => ({ morph, label: '', background: 'plain', text: null, bg, fg: '#d8d4c8', cursor: '#d8d4c8', palette: {} });
  return { work: null, movement: null, source: null, scenes: [scene(0, '#1c2026'), scene(1, '#3a2a20')], shaders: { plain: PLAIN }, art: [] };
}
