# N. Scene File Format

Status: Draft

## Questions this part must answer

- Every field: its type, its unit, required or optional, its default.
- Which way is up? Which way does the camera look?
- Colours: what range? What if a value is above 1?
- Materials: what does each field mean, and what values may it take?
- Meshes: which parts of OBJ must a reader accept, and what may it skip? How is the file found? What does `position` move?
- A field a reader doesn't know: ignore it, or refuse the file?
- How does a file say which version of the format it follows?

## Specification

The rules, with MUST, SHOULD and MAY.

- The scene format MUST be JSON.

## Examples

## Rationale
