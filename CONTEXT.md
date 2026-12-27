# Élevage Dofus

Raises, breeds and clones a Dofus mount herd (dragodinde, muldo, volkorne) by itself: it reads the
cheptel and the enclos in the running game, works out the deterministic plan to obtain every colour
up to a target generation, and carries each step out in the game. The rules are pure and live in
`@dd/core`; the engine (Effect + SQLite) stores what was read and decides, the companion acts in the
game, and a React page shows it.

## Language

**Mount**:
A breedable animal of one of three species (dragodinde, muldo, volkorne) — has a colour, a sex, a
repro status, a lineage, and lives in your cheptel. Two mounts breed only within their species.
_Avoid_: dragodinde for all three (it is one species; older code still says `Drago`), animal, horse.

**Cheptel**:
Your whole herd of mounts — every one you own, in any repro status and any location.
_Avoid_: herd, inventory, collection.

**Cheptel accounting**:
The derivation, from your cheptel + succès, of the stock sets (usable supply, owned, sink) and the
breeding plan. The one module (`cheptel.ts`) the recommender and the planner (`assistant.ts`) share.
_Avoid_: stock service, inventory calc.

**Colour**:
A mount race of one species (e.g. _Amande_, _Ebène et Rousse_), one per generation tier in the recipe
DAG; the same name can exist in two species. A bicolour is bred from two distinct parent colours; a
base colour (Amande/Dorée/Rousse for the dragodinde) is captured.
_Avoid_: race (the code field is `race`/`color`, but the domain noun is colour), breed, variant.

**Repro status**:
A mount's three-state reproduction readiness: _stérile_ → _fertile_ → _féconde_. Only a féconde
mount can breed; breeding sterilises both parents (fertility = 1).
_Avoid_: fertility boolean, breedable flag.

**Enclos**:
An enclosure that ripens its occupants toward féconde by burning fuel (endurance, maturité, amour,
the two serenity bars, and XP). Capacity 10.
_Avoid_: pen, paddock, pasture.

**Succès**:
An unlocked in-game achievement for a colour. It satisfies the goal (the "own ≥1" sink) so the planner
stops chasing that colour — but never counts as breeding supply, so a done colour that's a parent of
the target is still produced.
The game asks for a birth, so a received mount never unlocks one; generation 1, which cannot be
born, unlocks when it is first seen.
_Avoid_: achievement (English), goal, trophy.

**Received mount**:
A mount of generation 2 or higher that is not a child of one of our crosses: given or bought. It is
breeding supply like any other, but does not obtain its colour. Its colour is _reborn_ from two
received mounts of it (♂ and ♀), or bred by its recipe.
_Avoid_: gifted mount, foreign mount.

**Usable stock / sink / obtained**:
The three accounting distinctions a cheptel produces. _Usable stock_ = non-stérile, non-keeper mounts
(the breeding supply that covers parent-uses). _Sink_ = "own ≥1 of this colour" (an owned copy OR an
unlocked succès; not a received mount). _Obtained_ = colours you own, received mounts aside, OR have
the succès for (the goal/coverage set).

**Clonage**:
Recycling two same-generation stériles into one refreshed survivor (fertile again, gauges reset); the
other is consumed. No new mount is created.
_Avoid_: clone (verb is fine; the feature is clonage), duplication.

**Plan / Roadmap / Next step**:
_Plan_ = the deterministic bill-of-materials to own every colour ≤ target generation. _Roadmap_ = that
plan grouped by generation with per-colour owned/need progress. _Next step_ = the concrete batch to do
right now (raise / breed / clone / capture).
_Avoid_: schedule, pipeline.

**Keeper**:
A mount marked as a trophy to protect — never bred, never cloned, never counted as breeding supply.
_Avoid_: favourite, pinned, locked.
