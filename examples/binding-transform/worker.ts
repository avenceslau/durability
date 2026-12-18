import { Hono } from 'hono';

const app = new Hono();

app.notFound((c) => c.text('Not found', 404));

export default app;
