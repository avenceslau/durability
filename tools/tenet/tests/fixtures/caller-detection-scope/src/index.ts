// Regression: a `stub` parameter must not inherit the binding of a same-named
// variable in another method, which misattributed its calls to STOREFRONTS.

interface Env {
	STOREFRONTS: DurableObjectNamespace;
	INVENTORY: DurableObjectNamespace;
}

export class StockMonitor {
	constructor(private env: Env) {}

	async checkStorefront(storefrontId: DurableObjectId) {
		const stub = this.env.STOREFRONTS.get(storefrontId);

		await stub.isOpen();
		await stub.refreshListings();
	}

	private async checkInventory(stub: DurableObjectStub<Inventory>) {
		await stub.hasStock();
		await stub.listReservations();
	}

	async run() {
		const inventoryId = this.env.INVENTORY.idFromName("test");
		const inventoryStub = this.env.INVENTORY.get(inventoryId);

		await this.checkInventory(inventoryStub);
	}
}

export class Inventory {
	hasStock() {}
	listReservations() {}
}
