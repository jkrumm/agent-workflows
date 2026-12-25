/** A 2xx whose body breaks off after its headers arrived (a server's own stream error can drop both at once). */
export const halfBody = async (): Promise<Response> =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"text":'))
        controller.error(new Error('the connection dropped'))
      },
    }),
    { headers: { 'content-type': 'application/json' } },
  )
