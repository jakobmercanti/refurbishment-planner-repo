"""Whitelisted advection schemes for the supported OpenCFD dialect."""


def convection_scheme(name: str, *, steady: bool = True) -> str:
    scheme = {"upwind": "Gauss upwind", "linearUpwind": "Gauss linearUpwind grad(U)",
              "limitedLinear": "Gauss limitedLinear 1"}[name]
    # Remove the continuity-error contribution during steady SIMPLE iteration.
    # This does not relax residual or conservation acceptance requirements.
    return ("bounded " if steady else "") + scheme
