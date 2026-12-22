// The map needs none of this: `architura --project halden` draws it from the logs alone.
// These lines add what this shop writes in a way of its own.
export default {
  name: "Halden Prints",
  logs: [{ project: "halden" }],
  rules: [
    // the payment service: "[time] PAY captured order=0E6A826C amount=9600 after 362"
    { match: /\] PAY bank_timeout .* after (?<ms>\d+)/, method: "POST", path: "/charges", status: 503 },
    { match: /\] PAY declined .* after (?<ms>\d+)/, method: "POST", path: "/charges", status: 402 },
    { match: /\] PAY \w+ order=\w+ amount=\d+ after (?<ms>\d+)/, method: "POST", path: "/charges" },
  ],
  routes: ["/print/:slug", "/order/:id"],
};
