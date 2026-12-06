import { defineConfig } from 'vite';
import {
  doTransforms,
  type BindingTransform,
} from '@durability/transforms/vite';

const text = {
  bindingType: 'r2_bucket',
  module: './with-text.ts',
  factory: 'withText',
} satisfies BindingTransform;

export default defineConfig({
  plugins: [await doTransforms({ bindings: { FILES: text } })],
});
