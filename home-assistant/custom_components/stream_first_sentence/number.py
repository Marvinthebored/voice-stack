"""Puck listen window setting (puck schema v9): how long a silent listen is held open."""
from homeassistant.components.number import RestoreNumber
from homeassistant.const import UnitOfTime

from . import get_min_listen, set_min_listen


async def async_setup_platform(hass, config, async_add_entities, discovery_info=None):
    async_add_entities([PuckListenWindow()])


class PuckListenWindow(RestoreNumber):
    _attr_name = "Puck listen window"
    _attr_unique_id = "puck_listen_window"
    _attr_native_unit_of_measurement = UnitOfTime.SECONDS
    _attr_native_min_value = 2.0
    _attr_native_max_value = 15.0
    _attr_native_step = 0.5
    _attr_mode = "slider"

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        state = await self.async_get_last_state()
        if state is not None and state.state not in ("unknown", "unavailable", "none"):
            try:
                set_min_listen(float(state.state))
            except ValueError:
                pass
        self._attr_native_value = get_min_listen()

    async def async_set_native_value(self, value: float) -> None:
        set_min_listen(float(value))
        self._attr_native_value = float(value)
        self.async_write_ha_state()
