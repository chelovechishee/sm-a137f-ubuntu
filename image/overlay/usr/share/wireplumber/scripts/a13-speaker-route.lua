-- The loudspeaker's own ALSA sink always at 0 dB (/usr/share/wireplumber/
-- wireplumber.conf.d/a13-sound.conf):
-- - the card has no hardware volume for the loudspeaker (the UCM names no
--   mixer for it), so PipeWire applies the route's volume in software, in
--   the ALSA sink itself, under everything played there: the speaker's
--   filter (a13-speaker, whose volume is the person's slider) and a13-ring;
-- - that sink is hidden behind the speaker's filter: no slider reaches it
--   and its volume is never saved, so on a new install it stayed at
--   WirePlumber's default for a new route (device.routes.default-sink-
--   volume, 0.064 = -24 dB) and the whole loudspeaker was 24 dB quieter
--   than on an install whose user had set it before the filter came
--   (100 %, 1.0). Here the route is set to 1.0 whenever WirePlumber
--   selects it (start, profile change); the slider stays the filter's.
-- The earpiece and the headphones are left alone: their sinks are not
-- hidden, their volume is the person's.

devinfo = require ("device-info-cache")
log = Log.open_topic ("s-a13-speaker")

local CARD = "alsa_card.platform-sound"
local ROUTE = "[Out] Speaker"

-- the route's props as apply-routes takes them: arrays as Json
local function toJson (props)
  for _, k in ipairs { "channelVolumes", "channelMap", "iec958Codecs" } do
    if type (props [k]) == "table" then
      props [k] = Json.Array (props [k])
    end
  end
  return Json.Object (props)
end

SimpleEventHook {
  name = "device/a13-speaker-route-volume",
  after = { "device/find-stored-routes", "device/find-best-routes",
            "device/apply-route-props" },
  before = "device/apply-routes",
  interests = {
    EventInterest {
      Constraint { "event.type", "=", "select-routes" },
    },
  },
  execute = function (event)
    local device = event:get_subject ()
    local dev_info = devinfo:get_device_info (device)
    local selected = event:get_data ("selected-routes")
    if not dev_info or dev_info.name ~= CARD or not selected then
      return
    end

    local routes = {}
    local changed = false
    for device_id, route in pairs (selected) do
      local r = Json.Raw (route):parse ()
      local ri = devinfo.find_route_info (dev_info, r, false)
      if ri and ri.name == ROUTE and ri.direction == "Output" then
        local props = r.props or {}
        props.channelVolumes = { 1.0 }
        props.mute = false
        route = Json.Object { index = r.index, props = toJson (props) }:to_string ()
        changed = true
        log:info (device, ROUTE .. " at 0 dB")
      end
      routes [device_id] = route
    end
    if changed then
      event:set_data ("selected-routes", routes)
    end
  end
}:register ()
