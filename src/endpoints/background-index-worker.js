import { parentPort } from 'node:worker_threads';
import '../fetch-patch.js';
import { analyzeImage } from '../image-analysis.js';

parentPort.on('message', async ({ filePath, thumbnailResolution }) => {
    try {
        parentPort.postMessage({ metadata: await analyzeImage(filePath, thumbnailResolution) });
    } catch (error) {
        parentPort.postMessage({ error: error.message });
    }
});
