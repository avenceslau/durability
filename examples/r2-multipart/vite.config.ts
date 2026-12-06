import { defineConfig } from 'vite';
import { r2Upload } from 'durability/r2/upload/vite';

export default defineConfig({
  plugins: [r2Upload({ binding: 'UPLOADS', bucket: 'artifact-staging' })],
});
