// A reset draws 16 random bytes and writes them as 32 hex digits. The tests take the ids in
// sequence instead, so that a test can name the keys of the next generation.
export function seqGen(): () => string {
  let drawn = 0;
  return () => {
    drawn += 1;
    return drawn.toString(16).padStart(32, "0");
  };
}
