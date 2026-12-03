# Aurelia – Online Jewellery Shop (prototype)

Node.js + Express + MongoDB (Mongoose). Payments are simulated.

## Run
1. Install MongoDB locally (or use a MongoDB Atlas URI).
2. `npm install`
3. `npm start`  (optional env: `MONGO_URI`, `PORT`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`)
4. Open http://localhost:3000

Default admin (seeded on first run): admin@aurelia.test / admin123
Sample products are seeded if the catalogue is empty.

## Mock payments
- Card: any 13–19 digits succeeds; a number ending in 0000 is declined.
- UPI: name@bank succeeds; fail@upi is declined.
- Cash on delivery: order is placed with payment "Pending (COD)".
A failed payment creates no order and releases the reserved stock.
