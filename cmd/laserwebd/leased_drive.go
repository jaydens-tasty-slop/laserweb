//go:build linux && (amd64 || arm64 || arm)

package main

import (
	"context"
	"errors"
	"io"
	"sync"

	"laserweb/internal/brokerservice"
	"laserweb/internal/brokertransport"
	"laserweb/internal/drive"
	"laserweb/internal/protocol"
	"laserweb/internal/scsi"
	"laserweb/internal/transport"
)

var errNoLocalLease = errors.New("local drive lease is not active")

// leasedDrive adapts the existing lease-scoped drive service directly to the
// WebSocket transport. It preserves fresh media generations and independent
// policy validation without creating a second process or a local wire protocol.
type leasedDrive struct {
	mu      sync.Mutex
	service *brokerservice.Service
	lease   *brokertransport.Lease
}

func newLeasedDrive(machine *scsi.Machine, adapter drive.Adapter, random io.Reader) (*leasedDrive, error) {
	return newLeasedDriveWithReadLimit(machine, adapter, random, 0)
}

func newLeasedDriveWithReadLimit(machine *scsi.Machine, adapter drive.Adapter, random io.Reader, physicalReadBytes uint32) (*leasedDrive, error) {
	service, err := brokerservice.New(brokerservice.Options{
		Machine:           machine,
		Adapter:           adapter,
		Random:            random,
		PhysicalReadBytes: physicalReadBytes,
	})
	if err != nil {
		return nil, err
	}
	return &leasedDrive{service: service}, nil
}

func (d *leasedDrive) OpenLease(ctx context.Context, request brokertransport.LeaseRequest) (brokertransport.Lease, error) {
	if d == nil || d.service == nil {
		return brokertransport.Lease{}, errNoLocalLease
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.lease != nil {
		return brokertransport.Lease{}, errNoLocalLease
	}
	generation, err := d.service.OpenLease(ctx, request)
	if err != nil {
		return brokertransport.Lease{}, err
	}
	lease := brokertransport.Lease{
		SessionEpoch: request.SessionEpoch,
		Generation:   generation,
		LeaseID:      request.LeaseID,
	}
	d.lease = &lease
	return lease, nil
}

func (d *leasedDrive) Execute(ctx context.Context, messageID uint64, request protocol.Exec) (protocol.Result, error) {
	if d == nil || d.service == nil {
		return protocol.Result{}, errNoLocalLease
	}
	d.mu.Lock()
	if d.lease == nil {
		d.mu.Unlock()
		return protocol.Result{}, errNoLocalLease
	}
	lease := *d.lease
	d.mu.Unlock()
	return d.service.Execute(ctx, brokertransport.ExecuteRequest{
		Lease: lease, MessageID: messageID, Request: request,
	})
}

func (d *leasedDrive) CloseLease(ctx context.Context) error {
	if d == nil || d.service == nil {
		return errNoLocalLease
	}
	d.mu.Lock()
	if d.lease == nil {
		d.mu.Unlock()
		return errNoLocalLease
	}
	lease := *d.lease
	d.mu.Unlock()
	if err := d.service.CloseLease(ctx, lease); err != nil {
		return err
	}
	d.mu.Lock()
	if d.lease != nil && *d.lease == lease {
		d.lease = nil
	}
	d.mu.Unlock()
	return nil
}

var _ transport.Broker = (*leasedDrive)(nil)
