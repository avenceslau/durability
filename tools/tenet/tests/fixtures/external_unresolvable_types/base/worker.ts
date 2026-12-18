import { DurableObject } from 'cloudflare:workers';
import { AssetKind, SimpleOptions } from 'test-package';

export class MyDO extends DurableObject {
    async filterAssets(
        kinds: AssetKind[],
        options: SimpleOptions
    ): Promise<string[]> {
        return kinds.filter(k => k !== 'binary');
    }
}
