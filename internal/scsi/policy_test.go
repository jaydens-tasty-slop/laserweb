package scsi

import (
	"errors"
	"math"
	"testing"
)

func testGeneration(b byte) Generation {
	var g Generation
	g[0] = b
	return g
}

func request(g Generation, cdb []byte, direction Direction, length uint32) Request {
	return Request{
		Generation:     g,
		CDB:            cdb,
		Direction:      direction,
		TransferLength: length,
		TimeoutMS:      MinTimeoutMS,
	}
}

func getConfigurationCDB(allocation uint16) []byte {
	return []byte{0x46, 0, 0, 0, 0, 0, 0, byte(allocation >> 8), byte(allocation), 0}
}

func read10CDB(lba uint32, blocks uint16) []byte {
	return []byte{
		0x28, 0,
		byte(lba >> 24), byte(lba >> 16), byte(lba >> 8), byte(lba),
		0, byte(blocks >> 8), byte(blocks), 0,
	}
}

func mustMachine(t *testing.T, max uint32) *Machine {
	t.Helper()
	m, err := NewMachine(max)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func mustCandidate(t *testing.T, max uint32, g Generation) *Machine {
	t.Helper()
	m := mustMachine(t, max)
	if err := m.BeginCandidate(g); err != nil {
		t.Fatal(err)
	}
	return m
}

func mustValidate(t *testing.T, m *Machine, req Request) Command {
	t.Helper()
	cmd, err := m.Validate(req)
	if err != nil {
		t.Fatalf("Validate(%x): %v", req.CDB, err)
	}
	return cmd
}

func assertPolicyCode(t *testing.T, err error, want PolicyCode) {
	t.Helper()
	got, ok := PolicyCodeOf(err)
	if !ok || got != want {
		t.Fatalf("PolicyCodeOf(%v) = %v, %v; want %v, true", err, got, ok, want)
	}
}

func readyMachine(t *testing.T, max uint32, lastLBA uint32) (*Machine, Generation) {
	t.Helper()
	g := testGeneration(1)
	m := mustCandidate(t, max, g)
	inq := mustValidate(t, m, request(g, inquiryCDB, DirectionFromDevice, 36))
	data := make([]byte, 36)
	data[0] = 5
	if got := m.Observe(inq, Completion{IoctlCompleted: true, Data: data}); got != TransitionDeviceConfirmed {
		t.Fatalf("INQUIRY transition = %v", got)
	}
	tur := mustValidate(t, m, request(g, testUnitReadyCDB, DirectionNone, 0))
	m.Observe(tur, Completion{IoctlCompleted: true})
	capCmd := mustValidate(t, m, request(g, readCapacityCDB, DirectionFromDevice, 8))
	capData := []byte{byte(lastLBA >> 24), byte(lastLBA >> 16), byte(lastLBA >> 8), byte(lastLBA), 0, 0, 8, 0}
	if got := m.Observe(capCmd, Completion{IoctlCompleted: true, Data: capData}); got != TransitionReady {
		t.Fatalf("READ CAPACITY transition = %v", got)
	}
	return m, g
}

func TestValidateCoreCommandsAndState(t *testing.T) {
	g := testGeneration(3)
	m := mustCandidate(t, MaxDataIn, g)

	inqRequest := request(g, append([]byte(nil), inquiryCDB...), DirectionFromDevice, 36)
	inq := mustValidate(t, m, inqRequest)
	inqRequest.CDB[1] = 0xff
	if inq.CDB[1] != 0 {
		t.Fatal("admitted command did not retain a byte-identical private CDB copy")
	}
	if inq.Kind != CommandInquiry || inq.Generation() != g {
		t.Fatalf("unexpected INQUIRY command: %+v", inq)
	}

	_, err := m.Validate(request(g, testUnitReadyCDB, DirectionNone, 0))
	assertPolicyCode(t, err, PolicyStatePreconditionFailed)

	inqData := make([]byte, 36)
	inqData[0] = 5
	m.Observe(inq, Completion{IoctlCompleted: true, Data: inqData})

	requests := []struct {
		kind CommandKind
		req  Request
	}{
		{CommandInquiry, request(g, inquiryCDB, DirectionFromDevice, 36)},
		{CommandTestUnitReady, request(g, testUnitReadyCDB, DirectionNone, 0)},
		{CommandGetConfiguration, request(g, getConfigurationCDB(8), DirectionFromDevice, 8)},
		{CommandGetEventStatus, request(g, getEventCDB, DirectionFromDevice, 8)},
		{CommandReadCapacity10, request(g, readCapacityCDB, DirectionFromDevice, 8)},
	}
	for _, tc := range requests {
		cmd := mustValidate(t, m, tc.req)
		if cmd.Kind != tc.kind {
			t.Errorf("kind = %v, want %v", cmd.Kind, tc.kind)
		}
	}
	_, err = m.Validate(request(g, read10CDB(0, 1), DirectionFromDevice, LogicalBlockSize))
	assertPolicyCode(t, err, PolicyStatePreconditionFailed)
	_, err = m.Validate(request(g, readDVDCopyrightCDB, DirectionFromDevice, 8))
	assertPolicyCode(t, err, PolicyStatePreconditionFailed)

	tur := mustValidate(t, m, requests[1].req)
	m.Observe(tur, Completion{IoctlCompleted: true})
	capCmd := mustValidate(t, m, requests[4].req)
	capData := []byte{0, 0, 0, 9, 0, 0, 8, 0}
	m.Observe(capCmd, Completion{IoctlCompleted: true, Data: capData})
	copyright := mustValidate(t, m, request(g, readDVDCopyrightCDB, DirectionFromDevice, 8))
	if copyright.Kind != CommandReadDVDStructureCopyright {
		t.Fatalf("unexpected READ DVD STRUCTURE command: %+v", copyright)
	}

	read := mustValidate(t, m, request(g, read10CDB(4, 2), DirectionFromDevice, 2*LogicalBlockSize))
	if read.Kind != CommandRead10 || read.LBA != 4 || read.Blocks != 2 {
		t.Fatalf("unexpected READ(10): %+v", read)
	}
}

func TestValidForExecutionRejectsModifiedOrUnprovenCommands(t *testing.T) {
	m, generation := readyMachine(t, MaxDataIn, 100)
	commands := []Command{
		mustValidate(t, m, request(generation, testUnitReadyCDB, DirectionNone, 0)),
		mustValidate(t, m, request(generation, inquiryCDB, DirectionFromDevice, 36)),
		mustValidate(t, m, request(generation, getConfigurationCDB(128), DirectionFromDevice, 128)),
		mustValidate(t, m, request(generation, getEventCDB, DirectionFromDevice, 8)),
		mustValidate(t, m, request(generation, readCapacityCDB, DirectionFromDevice, 8)),
		mustValidate(t, m, request(generation, readDVDCopyrightCDB, DirectionFromDevice, 8)),
		mustValidate(t, m, request(generation, read10CDB(4, 2), DirectionFromDevice, 2*LogicalBlockSize)),
	}
	for _, command := range commands {
		if !command.ValidForExecution() {
			t.Errorf("validated %v rejected at execution boundary", command.Kind)
		}
	}

	tests := []struct {
		name   string
		mutate func(*Command)
	}{
		{"missing generation provenance", func(c *Command) { c.generation = Generation{} }},
		{"timeout", func(c *Command) { c.TimeoutMS = MaxCoreTimeoutMS + 1 }},
		{"kind", func(c *Command) { c.Kind = CommandKind(99) }},
		{"cdb", func(c *Command) { c.CDB[1] = 1 }},
		{"direction", func(c *Command) { c.Direction = DirectionNone }},
		{"transfer", func(c *Command) { c.TransferLength++ }},
		{"decoded lba", func(c *Command) { c.LBA++ }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			command := commands[len(commands)-1]
			command.CDB = append([]byte(nil), command.CDB...)
			tc.mutate(&command)
			if command.ValidForExecution() {
				t.Fatalf("modified command accepted: %+v", command)
			}
		})
	}

	transformed := commands[1]
	transformed.Kind = CommandTestUnitReady
	transformed.CDB = append([]byte(nil), testUnitReadyCDB...)
	transformed.Direction = DirectionNone
	transformed.TransferLength = 0
	if transformed.ValidForExecution() {
		t.Fatal("admitted INQUIRY was transformable into another valid command")
	}

	manual := directCommand(CommandInquiry, inquiryCDB, DirectionFromDevice, 36)
	manual.TimeoutMS = MinTimeoutMS
	if manual.ValidForExecution() {
		t.Fatal("publicly constructible command bypassed Machine.Validate provenance")
	}
}

func TestCandidateAllowsOnlyInquiry(t *testing.T) {
	g := testGeneration(7)
	m := mustCandidate(t, MaxDataIn, g)
	requests := []Request{
		request(g, testUnitReadyCDB, DirectionNone, 0),
		request(g, getConfigurationCDB(8), DirectionFromDevice, 8),
		request(g, getEventCDB, DirectionFromDevice, 8),
		request(g, readCapacityCDB, DirectionFromDevice, 8),
		request(g, readDVDCopyrightCDB, DirectionFromDevice, 8),
		request(g, read10CDB(0, 1), DirectionFromDevice, LogicalBlockSize),
	}
	for _, req := range requests {
		_, err := m.Validate(req)
		assertPolicyCode(t, err, PolicyStatePreconditionFailed)
	}
}

func TestValidateRejectsAllOtherOpcodes(t *testing.T) {
	m, g := readyMachine(t, MaxDataIn, 1024)
	allowed := map[byte]bool{0x00: true, 0x12: true, 0x25: true, 0x28: true, 0x46: true, 0x4a: true, 0xad: true}
	for opcode := 0; opcode < 256; opcode++ {
		if allowed[byte(opcode)] {
			continue
		}
		cdb := make([]byte, 10)
		cdb[0] = byte(opcode)
		_, err := m.Validate(request(g, cdb, DirectionNone, 0))
		assertPolicyCode(t, err, PolicyOpcodeDenied)
	}
}

func TestValidateRejectsFixedFieldMutations(t *testing.T) {
	m, g := readyMachine(t, MaxDataIn, 4096)
	tests := []struct {
		name      string
		req       Request
		fixedByte []int
	}{
		{"tur", request(g, testUnitReadyCDB, DirectionNone, 0), []int{1, 2, 3, 4, 5}},
		{"inquiry", request(g, inquiryCDB, DirectionFromDevice, 36), []int{1, 2, 3, 4, 5}},
		{"configuration", request(g, getConfigurationCDB(8), DirectionFromDevice, 8), []int{1, 2, 3, 4, 5, 6, 9}},
		{"event", request(g, getEventCDB, DirectionFromDevice, 8), []int{1, 2, 3, 4, 5, 6, 7, 8, 9}},
		{"capacity", request(g, readCapacityCDB, DirectionFromDevice, 8), []int{1, 2, 3, 4, 5, 6, 7, 8, 9}},
		{"dvd copyright", request(g, readDVDCopyrightCDB, DirectionFromDevice, 8), []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}},
		{"read", request(g, read10CDB(2, 1), DirectionFromDevice, LogicalBlockSize), []int{1, 6, 9}},
	}
	for _, tc := range tests {
		for _, index := range tc.fixedByte {
			for bit := byte(1); bit != 0; bit <<= 1 {
				mutated := append([]byte(nil), tc.req.CDB...)
				mutated[index] ^= bit
				req := tc.req
				req.CDB = mutated
				if _, err := m.Validate(req); err == nil {
					t.Errorf("%s byte %d bit %#x mutation accepted: %x", tc.name, index, bit, mutated)
				}
			}
		}
	}
}

func TestValidateMetadataAndBounds(t *testing.T) {
	m, g := readyMachine(t, 8_192, 10)
	tests := []struct {
		name string
		req  Request
		code PolicyCode
	}{
		{"empty cdb", request(g, nil, DirectionNone, 0), PolicyInvalidCDBLength},
		{"known wrong length", request(g, []byte{0x12, 0, 0, 0, 36}, DirectionFromDevice, 36), PolicyInvalidCDBLength},
		{"timeout low", Request{Generation: g, CDB: inquiryCDB, Direction: DirectionFromDevice, TransferLength: 36, TimeoutMS: MinTimeoutMS - 1}, PolicyTimeoutOutOfRange},
		{"timeout high", Request{Generation: g, CDB: inquiryCDB, Direction: DirectionFromDevice, TransferLength: 36, TimeoutMS: MaxCoreTimeoutMS + 1}, PolicyTimeoutOutOfRange},
		{"wrong direction", request(g, inquiryCDB, DirectionNone, 36), PolicyDirectionMismatch},
		{"wrong fixed length", request(g, inquiryCDB, DirectionFromDevice, 35), PolicyTransferLengthMismatch},
		{"config too small", request(g, getConfigurationCDB(7), DirectionFromDevice, 7), PolicyFieldDenied},
		{"config too large", request(g, getConfigurationCDB(8_193), DirectionFromDevice, 8_193), PolicyTransferTooLarge},
		{"config mismatch", request(g, getConfigurationCDB(8), DirectionFromDevice, 9), PolicyTransferLengthMismatch},
		{"config reserved", request(g, []byte{0x46, 0, 0, 0, 1, 0, 0, 0, 8, 0}, DirectionFromDevice, 8), PolicyReservedNonzero},
		{"config field", request(g, []byte{0x46, 1, 0, 0, 0, 0, 0, 0, 8, 0}, DirectionFromDevice, 8), PolicyFieldDenied},
		{"dvd copyright wrong length", request(g, readDVDCopyrightCDB[:11], DirectionFromDevice, 8), PolicyInvalidCDBLength},
		{"dvd copyright wrong direction", request(g, readDVDCopyrightCDB, DirectionNone, 8), PolicyDirectionMismatch},
		{"dvd copyright transfer mismatch", request(g, readDVDCopyrightCDB, DirectionFromDevice, 7), PolicyTransferLengthMismatch},
		{"read zero blocks", request(g, read10CDB(0, 0), DirectionFromDevice, 0), PolicyFieldDenied},
		{"read above negotiated max", request(g, read10CDB(0, 5), DirectionFromDevice, 5*LogicalBlockSize), PolicyTransferTooLarge},
		{"read wrong direction", request(g, read10CDB(0, 1), DirectionNone, LogicalBlockSize), PolicyDirectionMismatch},
		{"read length mismatch", request(g, read10CDB(0, 1), DirectionFromDevice, 1), PolicyTransferLengthMismatch},
		{"read range", request(g, read10CDB(10, 2), DirectionFromDevice, 2*LogicalBlockSize), PolicyLBAOutOfRange},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := m.Validate(tc.req)
			assertPolicyCode(t, err, tc.code)
		})
	}

	large, largeGen := readyMachine(t, MaxDataIn, math.MaxUint32-1)
	_, err := large.Validate(request(largeGen, read10CDB(math.MaxUint32-1, 2), DirectionFromDevice, 2*LogicalBlockSize))
	assertPolicyCode(t, err, PolicyLBAOutOfRange)
	mustValidate(t, large, request(largeGen, getConfigurationCDB(uint16(MaxConfigurationData)), DirectionFromDevice, MaxConfigurationData))
	mustValidate(t, large, request(largeGen, read10CDB(0, MaxBlocksPerRead), DirectionFromDevice, MaxDataIn))
	_, err = large.Validate(request(largeGen, read10CDB(0, MaxBlocksPerRead+1), DirectionFromDevice, (MaxBlocksPerRead+1)*LogicalBlockSize))
	assertPolicyCode(t, err, PolicyTransferTooLarge)
}

func TestValidateGenerationAndPolicyErrors(t *testing.T) {
	g := testGeneration(1)
	m := mustCandidate(t, MaxDataIn, g)
	for _, stale := range []Generation{{}, testGeneration(2)} {
		_, err := m.Validate(request(stale, inquiryCDB, DirectionFromDevice, 36))
		if !errors.Is(err, ErrStaleGeneration) {
			t.Fatalf("stale generation error = %v", err)
		}
		if _, ok := PolicyCodeOf(err); ok {
			t.Fatalf("stale generation classified as policy error")
		}
	}

	if PolicyNone.String() != "none" || PolicyCode(99).String() != "policy_code_99" {
		t.Fatal("unexpected policy code string")
	}
	if CommandReadDVDStructureCopyright.String() != "read_dvd_structure_copyright" ||
		CommandRead10.String() != "read_10" || CommandKind(99).String() != "command_99" {
		t.Fatal("unexpected command kind string")
	}
}
