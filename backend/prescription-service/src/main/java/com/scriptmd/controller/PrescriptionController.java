package com.scriptmd.controller;

import com.scriptmd.model.Prescription;
import com.scriptmd.service.PrescriptionService;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.Map;

// Internal service. Only the API gateway calls it (see InternalTokenFilter),
// and the gateway decides which doctor or patient may see which rows.
@RestController
@RequestMapping("/api/prescriptions")
public class PrescriptionController {

    private final PrescriptionService service;

    public PrescriptionController(PrescriptionService service) {
        this.service = service;
    }

    @GetMapping("/health")
    public ResponseEntity<String> health() {
        return ResponseEntity.ok("Prescription service running!");
    }

    @PostMapping
    public ResponseEntity<?> save(@RequestBody Prescription prescription) {
        try {
            return ResponseEntity.ok(service.save(prescription));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(Map.of("message", e.getMessage()));
        }
    }

    @GetMapping("/{id}")
    public ResponseEntity<Prescription> getById(@PathVariable Long id) {
        Prescription p = service.getById(id);
        return p == null ? ResponseEntity.notFound().build() : ResponseEntity.ok(p);
    }

    @GetMapping("/patient/{patientId}")
    public List<Prescription> getByPatientId(@PathVariable Long patientId) {
        return service.getByPatientId(patientId);
    }

    @GetMapping("/doctor/{doctorId}")
    public List<Prescription> getRecentForDoctor(@PathVariable Long doctorId,
                                                 @RequestParam(defaultValue = "20") int limit) {
        return service.getRecentForDoctor(doctorId, limit);
    }

    @GetMapping("/{id}/pdf")
    public ResponseEntity<byte[]> downloadPdf(@PathVariable Long id) {
        Prescription p = service.getById(id);
        if (p == null) return ResponseEntity.notFound().build();
        try {
            byte[] pdf = service.generatePdf(p);
            HttpHeaders headers = new HttpHeaders();
            headers.setContentType(MediaType.APPLICATION_PDF);
            headers.setContentDispositionFormData("attachment", "prescription-" + id + ".pdf");
            return ResponseEntity.ok().headers(headers).body(pdf);
        } catch (Exception e) {
            return ResponseEntity.status(500).build();
        }
    }
}
