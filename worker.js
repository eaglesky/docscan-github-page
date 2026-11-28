import { processImage } from './process.js';

self.onmessage = (e) => {
  const { id, ...job } = e.data;
  try {
    const r = processImage(job);
    self.postMessage({ id, ...r }, [r.data]);
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
