CREATE TABLE products (
  id serial PRIMARY KEY, slug text UNIQUE NOT NULL, name text NOT NULL, artist text NOT NULL, series text NOT NULL,
  about text NOT NULL, price integer NOT NULL CHECK (price > 0), stock integer NOT NULL CHECK (stock >= 0), seed integer NOT NULL);
CREATE TABLE orders (
  id text PRIMARY KEY, email text NOT NULL, name text NOT NULL, address text NOT NULL, total integer NOT NULL,
  status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE order_items (
  order_id text NOT NULL REFERENCES orders(id), product_id integer NOT NULL REFERENCES products(id),
  name text NOT NULL, quantity integer NOT NULL, price integer NOT NULL);

INSERT INTO products (slug, name, artist, series, about, price, stock, seed) VALUES
 ('low-tide', 'Low Tide', 'Ines Falk', 'Arcs', 'Quarter circles that meet like water leaving a beach.', 4800, 24, 11),
 ('signal-box', 'Signal Box', 'Ines Falk', 'Arcs', 'Drawn on a night train, from the lamps outside.', 4800, 18, 27),
 ('two-harbours', 'Two Harbours', 'Ines Falk', 'Arcs', 'One composition, turned once and printed over itself.', 5600, 9, 42),
 ('orchard-rows', 'Orchard Rows', 'Tomas Reyl', 'Blocks', 'Tree shadows at noon, counted and set in a grid.', 3900, 30, 58),
 ('night-shift', 'Night Shift', 'Tomas Reyl', 'Blocks', 'The windows of one office tower between two and three.', 3900, 4, 63),
 ('brickworks', 'Brickworks', 'Tomas Reyl', 'Blocks', 'A wall with every fifth brick missing.', 4200, 15, 79),
 ('metronome', 'Metronome', 'Aya Lindqvist', 'Discs', 'The same circle, a little later each time.', 5200, 21, 84),
 ('small-planets', 'Small Planets', 'Aya Lindqvist', 'Discs', 'Eleven discs in the order they were cut.', 5200, 12, 95),
 ('noon-noon', 'Noon, Noon', 'Aya Lindqvist', 'Discs', 'Two suns, for a kitchen without a window.', 6100, 7, 103),
 ('ridge-line', 'Ridge Line', 'Per Okafor', 'Peaks', 'Five days of walking, folded into triangles.', 4500, 26, 118),
 ('paper-fleet', 'Paper Fleet', 'Per Okafor', 'Peaks', 'Folded boats seen from the bridge above.', 4500, 3, 131),
 ('first-frost', 'First Frost', 'Per Okafor', 'Peaks', 'The morning the field turned into edges.', 5900, 14, 147);
