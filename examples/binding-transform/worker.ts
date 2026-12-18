import { Hono } from 'hono';

const app = new Hono();

app.notFound((context) => context.text('Not found', 404));

export default app;
