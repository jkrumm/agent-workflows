export async function listOrders(db, user) {
  return db.query('select * from orders where user = $1 order by created desc', [user])
}
