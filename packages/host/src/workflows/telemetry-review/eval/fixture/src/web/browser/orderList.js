export async function renderOrders(list) {
  const response = await fetch('/api/orders')
  const data = await response.json()
  list.replaceChildren(...data.items.map((order) => new Text(order.name)))
}
