"""GEO audit pipeline package."""

# pipeline/config.py(비밀, git 제외)가 없으면 config.sample.py 로 대체한다.
from common import config_fallback as _config_fallback

_config_fallback.install()
