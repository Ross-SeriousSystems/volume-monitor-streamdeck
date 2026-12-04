namespace VolumeMonitorBridge
{
    // Method order follows the Windows SDK. Unused methods before a called
    // method still occupy a slot in the native interface.
    [ComImport, Guid("2A07407E-6497-4A18-9787-32F79BD0D98F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IDeviceTopology
    {
        [PreserveSig] int GetConnectorCount(out uint count);
        [PreserveSig] int GetConnector(uint index, out IntPtr connector);
        [PreserveSig] int GetSubunitCount(out uint count);
        [PreserveSig] int GetSubunit(uint index, out IntPtr subunit);
    }

    [ComImport, Guid("9C2C4058-23F5-41DE-877A-DF3AF236A09E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IConnector
    {
        [PreserveSig] int GetType(out int connectorType);
        [PreserveSig] int GetDataFlow(out int flow);
        [PreserveSig] int ConnectTo(IntPtr connector);
        [PreserveSig] int Disconnect();
        [PreserveSig] int IsConnected(out int connected);
        [PreserveSig] int GetConnectedTo(out IntPtr connector);
    }

    [ComImport, Guid("AE2DE0E4-5BCA-4F2D-AA46-5D13F8FDB3A9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPart
    {
        [PreserveSig] int GetName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        [PreserveSig] int GetLocalId(out uint id);
        [PreserveSig] int GetGlobalId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetPartType(out int type);
        [PreserveSig] int GetSubType(out Guid type);
        [PreserveSig] int GetControlInterfaceCount(out uint count);
        [PreserveSig] int GetControlInterface(uint index, out IntPtr control);
        [PreserveSig] int EnumPartsIncoming(out IntPtr parts);
        [PreserveSig] int EnumPartsOutgoing(out IntPtr parts);
        [PreserveSig] int GetTopologyObject(out IntPtr topology);
        [PreserveSig] int Activate(int context, ref Guid iid, out IntPtr control);
    }

    // IAudioVolumeLevel exposes the inherited IPerChannelDbLevel vtable.
    [ComImport, Guid("7FB7B48F-531D-44A2-BCB3-5AD5A134B3DC"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioVolumeLevel
    {
        [PreserveSig] int GetChannelCount(out uint count);
        [PreserveSig] int GetLevelRange(uint channel, out float min, out float max, out float step);
        [PreserveSig] int GetLevel(uint channel, out float level);
        [PreserveSig] int SetLevel(uint channel, float level, IntPtr context);
        [PreserveSig] int SetLevelUniform(float level, IntPtr context);
        [PreserveSig] int SetLevelAllChannels(
            [In, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 1)] float[] levels,
            uint count, IntPtr context);
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioClient
    {
        [PreserveSig] int Initialize(int mode, uint flags, long duration, long periodicity, IntPtr format, IntPtr session);
        [PreserveSig] int GetBufferSize(out uint size);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint padding);
        [PreserveSig] int IsFormatSupported(int mode, IntPtr format, out IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
    }

    public static class HardwareAudio
    {
        private sealed class Range
        {
            internal float Min, Max, Step;
        }

        private sealed class Subunit
        {
            internal string Id, Name, EndpointId;
            internal IAudioVolumeLevel Control;
            internal Range[] Ranges;

            internal float[] ReadLevels()
            {
                var levels = new float[Ranges.Length];
                for (uint i = 0; i < levels.Length; i++)
                {
                    Check(Control.GetLevel(i, out levels[i]));
                    if (!Finite(levels[i])) throw new InvalidOperationException("Invalid hardware dB level");
                }
                return levels;
            }
        }

        private sealed class Endpoint
        {
            internal string Id, Name;
            internal IAudioEndpointVolume Volume;
            internal IAudioMeterInformation Meter;
            internal float[] Peaks;
            internal uint Mask;
            internal bool? HardwareMeter;
        }

        private const int InProcess = 1;
        private const int AllContexts = 23;
        private const int Active = 1;
        private const int HardwareMeterFlag = 4;
        private const string EndpointControlPrefix = "endpoint:";
        private static Dictionary<string, Subunit> subunits;
        private static Dictionary<string, Endpoint> endpoints;

        public static Dictionary<string, object> Discover()
        {
            var nextSubunits = new Dictionary<string, Subunit>(StringComparer.OrdinalIgnoreCase);
            var nextEndpoints = new Dictionary<string, Endpoint>(StringComparer.OrdinalIgnoreCase);
            var errors = new List<Dictionary<string, object>>();
            IMMDeviceCollection devices = null;
            try
            {
                Check(CoreAudio.Enumerator().EnumAudioEndpoints(EDataFlow.eRender, Active, out devices));
                int count;
                Check(devices.GetCount(out count));
                for (int i = 0; i < count; i++)
                {
                    IMMDevice device = null;
                    string name = null;
                    try
                    {
                        Check(devices.Item(i, out device));
                        string id = CoreAudio.GetDeviceId(device);
                        if (String.IsNullOrEmpty(id)) continue;
                        name = CoreAudio.GetFriendlyName(device) ?? id;
                        var endpoint = new Endpoint { Id = id, Name = name };
                        nextEndpoints.Add(id, endpoint);
                        try { endpoint.Volume = Activate<IAudioEndpointVolume>(device); }
                        catch (Exception ex) { errors.Add(Error(name, ex)); }
                        try { DescribeMeter(device, endpoint); }
                        catch (Exception ex) { errors.Add(Error(name, ex)); }
                        DiscoverSubunits(device, id, nextSubunits);
                    }
                    catch (Exception ex) { errors.Add(Error(name, ex)); }
                    finally { Release(device); }
                }
            }
            catch (Exception ex)
            {
                ReleaseCatalog(nextSubunits, nextEndpoints);
                return new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } };
            }
            finally { Release(devices); }

            Dispose();
            subunits = nextSubunits;
            endpoints = nextEndpoints;
            var controls = new List<Dictionary<string, object>>();
            foreach (Subunit subunit in subunits.Values)
            {
                var ranges = new List<Dictionary<string, object>>();
                foreach (Range range in subunit.Ranges)
                    ranges.Add(new Dictionary<string, object> {
                        { "minDb", range.Min }, { "maxDb", range.Max }, { "stepDb", range.Step }
                    });
                controls.Add(new Dictionary<string, object> {
                    { "id", subunit.Id }, { "name", subunit.Name }, { "endpointId", subunit.EndpointId }, { "ranges", ranges }
                });
            }

            var meters = new List<Dictionary<string, object>>();
            foreach (Endpoint endpoint in endpoints.Values)
                meters.Add(new Dictionary<string, object> {
                    { "id", endpoint.Id }, { "name", endpoint.Name }, { "channelMask", endpoint.Mask },
                    { "volumeControlId", endpoint.Volume == null ? null : EndpointControlPrefix + endpoint.Id },
                    { "channelCount", endpoint.Peaks == null ? 0 : endpoint.Peaks.Length },
                    { "hardwareMeter", endpoint.HardwareMeter }
                });
            return new Dictionary<string, object> {
                { "ok", true }, { "subunits", controls }, { "endpoints", meters }, { "errors", errors }
            };
        }

        private static void DiscoverSubunits(IMMDevice device, string endpointId, Dictionary<string, Subunit> found)
        {
            var topology = Activate<IDeviceTopology>(device);
            if (topology == null) return;
            Exception connectionError = null;
            try
            {
                uint count;
                Check(topology.GetConnectorCount(out count));
                for (uint i = 0; i < count; i++)
                {
                    IConnector connector = null;
                    IPart connectedPart = null;
                    IDeviceTopology adapter = null;
                    try
                    {
                        IntPtr pointer;
                        if (topology.GetConnector(i, out pointer) < 0) continue;
                        connector = Take<IConnector>(pointer);
                        if (connector == null) continue;
                        Check(connector.GetConnectedTo(out pointer));
                        connectedPart = Take<IPart>(pointer);
                        if (connectedPart == null || connectedPart.GetTopologyObject(out pointer) < 0) continue;
                        adapter = Take<IDeviceTopology>(pointer);
                        if (adapter != null) ReadSubunits(adapter, endpointId, found);
                    }
                    catch (Exception ex) { connectionError = ex; }
                    finally
                    {
                        Release(adapter);
                        Release(connectedPart);
                        Release(connector);
                    }
                }
            }
            finally { Release(topology); }
            if (connectionError != null) throw connectionError;
        }

        private static void ReadSubunits(IDeviceTopology adapter, string endpointId, Dictionary<string, Subunit> found)
        {
            uint count;
            Check(adapter.GetSubunitCount(out count));
            for (uint i = 0; i < count; i++)
            {
                IPart part = null;
                IAudioVolumeLevel volume = null;
                try
                {
                    IntPtr pointer;
                    if (adapter.GetSubunit(i, out pointer) < 0) continue;
                    part = Take<IPart>(pointer);
                    string id, name;
                    if (part == null || part.GetGlobalId(out id) < 0 || String.IsNullOrEmpty(id) || found.ContainsKey(id))
                        continue;
                    Guid volumeId = typeof(IAudioVolumeLevel).GUID;
                    if (part.Activate(InProcess, ref volumeId, out pointer) < 0) continue;
                    volume = Take<IAudioVolumeLevel>(pointer);
                    uint channels;
                    if (volume == null || volume.GetChannelCount(out channels) < 0 || channels == 0 || channels > 64)
                        continue;
                    var ranges = new Range[channels];
                    for (uint channel = 0; channel < channels; channel++)
                    {
                        var range = new Range();
                        Check(volume.GetLevelRange(channel, out range.Min, out range.Max, out range.Step));
                        if (!Finite(range.Min) || !Finite(range.Max) || !Finite(range.Step) || range.Min >= range.Max || range.Step < 0)
                            throw new InvalidOperationException("Invalid hardware dB range");
                        ranges[channel] = range;
                    }
                    part.GetName(out name);
                    found.Add(id, new Subunit {
                        Id = id, Name = String.IsNullOrEmpty(name) ? "Hardware volume" : name,
                        EndpointId = endpointId, Control = volume, Ranges = ranges
                    });
                    volume = null; // The catalog owns this reference.
                }
                catch (Exception) { }
                finally
                {
                    Release(volume);
                    Release(part);
                }
            }
        }

        private static void DescribeMeter(IMMDevice device, Endpoint endpoint)
        {
            endpoint.Meter = Activate<IAudioMeterInformation>(device);
            if (endpoint.Meter == null) return;
            int count, flags;
            Check(endpoint.Meter.GetMeteringChannelCount(out count));
            if (count < 1 || count > 64) return;
            endpoint.Peaks = new float[count];
            if (endpoint.Meter.QueryHardwareSupport(out flags) >= 0)
                endpoint.HardwareMeter = (flags & HardwareMeterFlag) != 0;

            var client = Activate<IAudioClient>(device);
            if (client == null) return;
            IntPtr format = IntPtr.Zero;
            try
            {
                if (client.GetMixFormat(out format) < 0 || format == IntPtr.Zero) return;
                // WAVEFORMATEXTENSIBLE. An exact channel count and explicit mask
                // are required before treating the meter indices as speaker slots.
                if ((ushort)Marshal.ReadInt16(format, 0) == 0xFFFE &&
                    Marshal.ReadInt16(format, 2) == count && Marshal.ReadInt16(format, 16) >= 22)
                    endpoint.Mask = unchecked((uint)Marshal.ReadInt32(format, 20));
            }
            finally
            {
                if (format != IntPtr.Zero) Marshal.FreeCoTaskMem(format);
                Release(client);
            }
        }

        public static Dictionary<string, object> Read(string[] ids, string[] meterIds)
        {
            var levels = new List<Dictionary<string, object>>();
            var peaks = new List<Dictionary<string, object>>();
            if (subunits != null)
            {
                foreach (string id in ids ?? new string[0])
                {
                    Subunit subunit;
                    if (String.IsNullOrEmpty(id)) continue;
                    try
                    {
                        if (subunits.TryGetValue(id, out subunit))
                            levels.Add(State(subunit, subunit.ReadLevels()));
                        else
                        {
                            Endpoint endpoint = FindEndpointControl(id);
                            if (endpoint != null) levels.Add(ReadEndpointControl(id, endpoint));
                        }
                    }
                    catch (Exception) { }
                }
                foreach (string id in meterIds ?? new string[0])
                {
                    Endpoint endpoint;
                    if (String.IsNullOrEmpty(id) || !endpoints.TryGetValue(id, out endpoint) || endpoint.Peaks == null)
                        continue;
                    try
                    {
                        if (endpoint.Meter.GetChannelsPeakValues(endpoint.Peaks.Length, endpoint.Peaks) >= 0)
                            peaks.Add(new Dictionary<string, object> { { "id", id }, { "peaks", endpoint.Peaks } });
                    }
                    catch (Exception) { }
                }
            }
            return new Dictionary<string, object> {
                { "ok", true }, { "needsDiscovery", subunits == null }, { "levels", levels }, { "meters", peaks }
            };
        }

        public static Dictionary<string, object> Write(string id, float[] expectedDb, float[] levelsDb)
        {
            Subunit subunit;
            if (subunits == null || String.IsNullOrEmpty(id) || !subunits.TryGetValue(id, out subunit))
                return new Dictionary<string, object> { { "ok", false }, { "error", "Hardware subunit unavailable" } };

            var result = new Dictionary<string, object> { { "ok", false } };
            try
            {
                var before = subunit.ReadLevels();
                result["state"] = State(subunit, before);
                if (expectedDb == null || levelsDb == null || before.Length != expectedDb.Length || before.Length != levelsDb.Length)
                    throw new InvalidOperationException("Invalid hardware channel count");
                for (int i = 0; i < before.Length; i++)
                {
                    Range range = subunit.Ranges[i];
                    if (!Finite(expectedDb[i]) || !Finite(levelsDb[i]) || levelsDb[i] < range.Min || levelsDb[i] > range.Max)
                        throw new InvalidOperationException("Invalid hardware dB value");
                    double tolerance = Math.Max(Math.Max(1e-7, Math.Abs(before[i]) * 1e-7), range.Step / 8);
                    if (Math.Abs(before[i] - expectedDb[i]) > tolerance)
                    {
                        result["conflict"] = true;
                        result["error"] = "Hardware volume changed externally";
                        return result;
                    }
                }

                // Publish fresh state after the call, including on a driver failure.
                result.Remove("state");
                int hr = subunit.Control.SetLevelAllChannels(levelsDb, (uint)levelsDb.Length, IntPtr.Zero);
                result["state"] = State(subunit, subunit.ReadLevels());
                Check(hr);
                result["ok"] = true;
            }
            catch (Exception ex) { result["error"] = ex.Message; }
            return result;
        }

        public static Dictionary<string, object> WriteEndpoint(string id, float expectedVolume, bool expectedMuted,
            bool changeMute, float value)
        {
            var result = new Dictionary<string, object> { { "ok", false } };
            Endpoint endpoint = FindEndpointControl(id);
            if (endpoint == null)
            {
                result["error"] = "Windows playback endpoint unavailable";
                return result;
            }
            try
            {
                float max = changeMute ? 1 : 100;
                if (!Finite(expectedVolume) || expectedVolume < 0 || expectedVolume > 100 ||
                    !Finite(value) || value < 0 || value > max || (changeMute && value != 0 && value != 1))
                    throw new InvalidOperationException("Invalid Windows volume or mute value");
                var before = ReadEndpointControl(id, endpoint);
                result["state"] = before;
                if (Math.Abs((float)before["volume"] - expectedVolume) > 0.001f ||
                    (bool)before["muted"] != expectedMuted)
                {
                    result["conflict"] = true;
                    result["error"] = "Windows volume or mute changed externally";
                    return result;
                }
                result.Remove("state");
                int hr = changeMute ? endpoint.Volume.SetMute((int)value, IntPtr.Zero) :
                    endpoint.Volume.SetMasterVolumeLevelScalar(value / 100.0f, IntPtr.Zero);
                result["state"] = ReadEndpointControl(id, endpoint);
                Check(hr);
                result["ok"] = true;
            }
            catch (Exception ex) { result["error"] = ex.Message; }
            return result;
        }

        private static Endpoint FindEndpointControl(string id)
        {
            Endpoint endpoint;
            return endpoints != null && id != null && id.StartsWith(EndpointControlPrefix, StringComparison.Ordinal) &&
                endpoints.TryGetValue(id.Substring(EndpointControlPrefix.Length), out endpoint) && endpoint.Volume != null
                ? endpoint : null;
        }

        private static Dictionary<string, object> ReadEndpointControl(string id, Endpoint endpoint)
        {
            float scalar;
            int muted;
            Check(endpoint.Volume.GetMasterVolumeLevelScalar(out scalar));
            Check(endpoint.Volume.GetMute(out muted));
            if (!Finite(scalar)) throw new InvalidOperationException("Invalid Windows volume level");
            return new Dictionary<string, object> {
                { "id", id }, { "volume", Math.Max(0, Math.Min(1, scalar)) * 100 }, { "muted", muted != 0 }
            };
        }

        private static Dictionary<string, object> State(Subunit subunit, float[] levels)
        {
            return new Dictionary<string, object> { { "id", subunit.Id }, { "levelsDb", levels } };
        }

        private static Dictionary<string, object> Error(string endpoint, Exception ex)
        {
            return new Dictionary<string, object> { { "endpoint", endpoint }, { "error", ex.Message } };
        }

        private static bool Finite(float value)
        {
            return !Single.IsNaN(value) && !Single.IsInfinity(value);
        }

        private static void Check(int hr)
        {
            // Ignore unrelated thread-local error info from earlier COM calls.
            Marshal.ThrowExceptionForHR(hr, new IntPtr(-1));
        }

        private static T Activate<T>(IMMDevice device) where T : class
        {
            IntPtr pointer;
            Guid iid = typeof(T).GUID;
            return device.Activate(ref iid, AllContexts, IntPtr.Zero, out pointer) < 0 ? null : Take<T>(pointer);
        }

        private static T Take<T>(IntPtr pointer) where T : class
        {
            if (pointer == IntPtr.Zero) return null;
            object instance = null;
            try
            {
                instance = Marshal.GetObjectForIUnknown(pointer);
                T typed = instance as T;
                if (typed == null) Release(instance);
                return typed;
            }
            finally { Marshal.Release(pointer); }
        }

        private static void Release(object instance)
        {
            if (instance != null) Marshal.ReleaseComObject(instance);
        }

        private static void ReleaseCatalog(Dictionary<string, Subunit> controls, Dictionary<string, Endpoint> meters)
        {
            if (controls != null)
                foreach (Subunit subunit in controls.Values) Release(subunit.Control);
            if (meters != null)
                foreach (Endpoint endpoint in meters.Values)
                {
                    Release(endpoint.Volume);
                    Release(endpoint.Meter);
                }
        }

        public static void Dispose()
        {
            ReleaseCatalog(subunits, endpoints);
            subunits = null;
            endpoints = null;
        }
    }
}
