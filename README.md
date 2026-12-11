# Multiplayer for bb

Connects the [bb](https://github.com/get-bb/bb) instances of a team through a
hub, so that members see each other's threads in their own bb.

```mermaid
flowchart LR
  A["Alice's bb"] <--> H[hub]
  B["Bob's bb"] <--> H
```

Why it exists, and the principles: [docs/VISION.md](docs/VISION.md).

## License

[MIT](LICENSE)
