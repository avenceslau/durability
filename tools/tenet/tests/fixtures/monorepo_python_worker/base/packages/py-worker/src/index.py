from workers import WorkerEntrypoint


class PyWorker(WorkerEntrypoint):
    async def get_user(self, id):
        return id
