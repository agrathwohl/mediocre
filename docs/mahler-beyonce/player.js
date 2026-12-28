import { bootStage } from '../js/webgl-stage-player.js';

bootStage([
  { id: 'mvt1', roman: 'I–III', jsonUrl: './assets/mvt1.json' },
]).catch((err) => {
  console.error(err);
  const el = document.getElementById('load-status');
  if (el) el.textContent = `Error: ${err.message}`;
});
