// The few extension APIs the two scripts use, declared here instead of a types dependency.
declare namespace chrome {
  namespace runtime {
    const id: string
    function getURL(path: string): string
    function getPlatformInfo(): Promise<unknown>
    function sendMessage(message: unknown): Promise<unknown>
    const onMessage: {
      addListener(
        listener: (message: unknown, sender: { id?: string }, sendResponse: (response: unknown) => void) => boolean,
      ): void
    }
  }
}
