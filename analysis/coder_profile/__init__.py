"""coder_profile: offline coding-agent transcript analyzer.

An agent (Claude, via the Anthropic SDK tool-use loop) drives the analysis,
but all numeric computation is delegated to deterministic Python tools in this
package. Adapters normalize each coding agent's transcript format into one
``Event`` model so the rest of the pipeline is source-agnostic.
"""

__version__ = "0.1.0"
