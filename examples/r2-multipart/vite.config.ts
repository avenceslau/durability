import { defineConfig } from 'vite';
import { doTransforms } from '@durability/transforms/vite';
import { r2Uploads } from 'durability/r2/upload/vite';

export default defineConfig({
  plugins: [await doTransforms({ bindings: { ARTIFACTS: r2Uploads } })],
});
