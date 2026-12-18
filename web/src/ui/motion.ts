import * as T from "three";

// Two-link inverse kinematics. Project the preferred bend direction
// onto the plane perpendicular to the shoulder-to-target line.
// Clamp the target to the reachable arc in place.
export function solveElbow(start: T.Vector3, target: T.Vector3, pole: T.Vector3, a: number, b: number) {
  const ray = target.clone().sub(start);
  const distance = T.MathUtils.clamp(ray.length(), Math.abs(a - b) + 0.002, a + b - 0.002);
  ray.normalize();
  target.copy(start).addScaledVector(ray, distance);
  const bend = pole.clone().addScaledVector(ray, -ray.dot(pole)).normalize();
  const along = (a * a - b * b + distance * distance) / (2 * distance);
  return start
    .clone()
    .addScaledVector(ray, along)
    .addScaledVector(bend, Math.sqrt(Math.max(0, a * a - along * along)));
}

// Exact step of a critically damped spring. Keep velocity when the target
// changes mid-gesture, including notes recognized after their onset.
export function follow(rate = 20) {
  let value = 0;
  let velocity = 0;
  return (target: number, dt: number) => {
    if (dt === 0) return value;
    // Reset on a new take, a seek or resuming after a suspended tab.
    if (dt < 0 || dt > 0.35 || (Math.abs(value - target) < 1e-5 && Math.abs(velocity) < 1e-4)) {
      velocity = 0;
      value = target;
      return value;
    }
    const offset = value - target;
    const impulse = (velocity + rate * offset) * dt;
    const decay = Math.exp(-rate * dt);
    velocity = (velocity - rate * impulse) * decay;
    value = target + (offset + impulse) * decay;
    return value;
  };
}
