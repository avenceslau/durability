import { DurableObject, RequestInfo, ResponseInit } from '@cloudflare/workers-types';

export class MyDO extends DurableObject {
    async handleRequest(request: RequestInfo): Promise<ResponseInit> {
        return {
            status: 200,
            statusText: 'OK',
        };
    }
}
