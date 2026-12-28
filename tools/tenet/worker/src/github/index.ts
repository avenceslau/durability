import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { GitHubError, openGitHub } from '../../../github';
import { httpStatus } from '../runtime';
import { analyze } from './analyze';

const request = v.strictObject({
  url: v.string(),
  head: v.optional(v.string()),
  base: v.optional(v.string()),
});
const limit = bodyLimit({
  maxSize: 4096,
  onError: (context) =>
    context.json(
      { status: 'incomplete', error: 'Request exceeds 4 KiB' },
      httpStatus.payloadTooLarge
    ),
});

export const github = new Hono();

github.post('/', limit, async (context) => {
  let body;
  try {
    body = await context.req.json();
  } catch {
    return context.json(
      { status: 'incomplete', error: 'Invalid JSON request' },
      httpStatus.badRequest
    );
  }

  const input = v.safeParse(request, body);
  if (!input.success) {
    return context.json(
      {
        status: 'incomplete',
        error: 'Expected url and optional base/head refs',
      },
      httpStatus.badRequest
    );
  }

  try {
    const source = await openGitHub(input.output);
    return context.json(await analyze(source));
  } catch (error) {
    if (error instanceof GitHubError) {
      return context.json(
        { status: 'incomplete', code: error.code, error: error.message },
        error.code === 'invalid_input'
          ? httpStatus.badRequest
          : httpStatus.unprocessableContent
      );
    }
    return context.json(
      { status: 'incomplete', error: 'Analysis failed' },
      httpStatus.internalServerError
    );
  }
});
