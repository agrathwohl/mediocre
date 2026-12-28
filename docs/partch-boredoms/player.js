import { bootStage } from '../js/webgl-stage-player.js';

bootStage([
  { id: 'mvt1', roman: 'I', jsonUrl: './assets/mvt1.json' },
  { id: 'mvt2', roman: 'II', jsonUrl: './assets/mvt2.json' },
  { id: 'mvt3', roman: 'III', jsonUrl: './assets/mvt3.json' },
  { id: 'mvt4', roman: 'IV', jsonUrl: './assets/mvt4.json' },
]).catch((err) => {
  console.error(err);
  const el = document.getElementById('load-status');
  if (el) el.textContent = `Error: ${err.message}`;
});
