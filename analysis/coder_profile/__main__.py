"""``python -m coder_profile`` entry — delegates to cli.main."""
from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
