import { Hono } from 'hono';
import { github } from './github';

export default new Hono().route('/github', github);
